// The real things of the game world a 大書庫 請求票 can name, and the facts a generated book about them must keep to.
//
// The one place the list is built: once per process, at load, from the product definitions. Each entry is
// { id, kind, name, hint, facts, names_outcomes } — `hint` is the short line the selection prompt shows beside the name,
// `facts` are the sentences the title / skeleton / body prompts carry, and `names_outcomes` says that those facts name
// everything a seed or an egg can grow into. An id is `<kind>:<definition id>`.
//
//   cradle_item      星の揺り籠の種・球根・卵 (what can grow from each, all of it, by name)
//   cradle_plant     the plants that grow from them
//   cradle_creature  the creatures that hatch from them
//   location         the field 舞台 of the 学園 and the 山林 (with its 採取の地点 and what is found there)
//   gathering_point  the 採取の地点 of the 山林
//   forest_creature  the creatures met in the 山林
//   keepsake         学園生ゆかりの品
//   dungeon_material ダンジョンの素材
//
// A place that yields a seed or an egg says what that seed or egg is, where it grows and what can grow from it: named alone, it would be
// left for the book to invent.
//
// Left out on purpose, because a book would give away what the player has yet to meet or name something that is not a
// thing of the world: a grown creature's mutation, the event-screen 舞台, the auction's internal seeds. A forest
// creature's speaking basis and its other acting directions are not facts about it and stay out too. The materials
// gathering_points.json defines are the very items of the star cradle (same item_id), so they are one entry, not two.
//
// A malformed definition, an unresolvable reference or a repeated id fails fast at load.

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { normalizeDungeonMaterialCatalog } from './dungeonMaterialCatalog.mjs';
import { academyMapPlaceOfLocation } from './routingDestinations.mjs';
import { validateStarCradleCatalog } from './starCradleCatalog.mjs';
import { createStorageApi } from './storage.mjs';

// How many real things one 請求票 may be taken to name.
export const LIBRARY_MAX_REAL_ENTITIES = 3;

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`library real entity ${label} must be a non-empty string`);
  return value.trim();
}

function requiredArray(value, label) {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`library real entity ${label} must be a non-empty array`);
  return value;
}

function withoutFullStop(sentence) {
  return sentence.replace(/。$/, '');
}

function weeksText({ min, max }) {
  return min === max ? `${min}週` : `${min}〜${max}週`;
}

function placeText(locationId) {
  const place = academyMapPlaceOfLocation(locationId);
  return `${place.region_label}の「${place.display_name}」`;
}

// Where the seed or egg grows, and in how many weeks.
function growingText(item) {
  return item.kind === 'creature'
    ? `星の揺り籠に置くと${weeksText(item.reveal_weeks)}で孵る。`
    : `星の揺り籠の鉢に植えると${weeksText(item.reveal_weeks)}で育つ。`;
}

// Everything the seed or egg can grow into, by name.
function outcomesText(item, cradle) {
  const hatches = item.kind === 'creature';
  const outcomes = item.outcome_pool.map((id) => (hatches ? cradle.creaturesById : cradle.plantsById).get(id));
  const names = outcomes.map((outcome) => `${outcome.name}（${withoutFullStop(outcome.flavor)}）`).join('、');
  return `「${item.name}」から${hatches ? '孵る生き物' : '育つ草花'}は次の${outcomes.length}種のいずれかで、ほかの種は無い: ${names}。`;
}

function cradleEntities(cradle, points) {
  const foundAtText = (item) => points.filter((point) => point.material.item_id === item.item_id)
    .map((point) => `${placeText(point.location_id)}で見つかる。`).join('');
  const items = cradle.seedItems.map((item) => {
    const hatches = item.kind === 'creature';
    const foundAt = points.filter((point) => point.material.item_id === item.item_id);
    return {
      id: `cradle_item:${item.item_id}`,
      kind: 'cradle_item',
      name: item.name,
      hint: hatches ? '星の揺り籠で孵す卵' : '星の揺り籠の鉢に植える種や球根',
      facts: [
        item.description,
        ...foundAt.map((point) => `${placeText(point.location_id)}で見つかる。${point.description}`),
        growingText(item),
        outcomesText(item, cradle)
      ],
      names_outcomes: true
    };
  });
  // What a plant or a creature comes from, with the first sentence of that seed's or egg's description (what it is like).
  const sourceTexts = (id) => cradle.seedItems.filter((item) => item.outcome_pool.includes(id)).map((item) => {
    const likeness = `「${item.name}」は、${item.description.slice(0, item.description.indexOf('。') + 1)}${foundAtText(item)}`;
    return item.kind === 'creature'
      ? `「${item.name}」を星の揺り籠に置くと、${weeksText(item.reveal_weeks)}で孵ることのある生き物。${likeness}`
      : `「${item.name}」を星の揺り籠の鉢に植えると、${weeksText(item.reveal_weeks)}で育つことのある草花。${likeness}`;
  });
  const plants = cradle.plants.map((plant) => ({
    id: `cradle_plant:${plant.id}`,
    kind: 'cradle_plant',
    name: plant.name,
    hint: `草花。${withoutFullStop(plant.flavor)}`,
    facts: [plant.flavor, ...sourceTexts(plant.id)],
    names_outcomes: false
  }));
  const creatures = cradle.creatures.map((creature) => ({
    id: `cradle_creature:${creature.id}`,
    kind: 'cradle_creature',
    name: creature.name,
    hint: `生き物。${withoutFullStop(creature.flavor)}`,
    facts: [creature.flavor, ...sourceTexts(creature.id)],
    names_outcomes: false
  }));
  return [...items, ...plants, ...creatures];
}

// The seed or egg a point yields, or null for a point that yields the week's material.
function cradleItemOfPoint(point, cradle) {
  if (point.material.item_id === undefined) return null;
  const item = cradle.seedItemsById.get(point.material.item_id);
  if (!item) throw new Error(`library real entity gathering point ${point.point_id} yields an unknown item: ${point.material.item_id}`);
  return item;
}

function gatheredText(item, cradle) {
  if (item === null) return '週ごとに変わる魔力の素材が採れる。';
  return `「${item.name}」が採れる。${item.description}${growingText(item)}${outcomesText(item, cradle)}`;
}

function locationEntities(locations, points, cradle) {
  return locations.filter((location) => location.screen === 'field').map((location) => {
    const place = academyMapPlaceOfLocation(location.id);
    const found = points.filter((point) => point.location_id === location.id)
      .map((point) => ({ point, item: cradleItemOfPoint(point, cradle) }));
    return {
      id: `location:${location.id}`,
      kind: 'location',
      name: place.display_name,
      hint: `${place.region_label}の場所`,
      facts: [
        `${place.region_label}にある場所。`,
        `そこで見える様子: ${requiredText(location.visible_situation, `location ${location.id} visible_situation`)}`,
        ...found.map(({ point, item }) => `採取の地点「${point.display_name}」: ${point.description}${gatheredText(item, cradle)}`)
      ],
      names_outcomes: found.some(({ item }) => item !== null)
    };
  });
}

function gatheringPointEntities(points, cradle) {
  return points.map((point) => {
    const item = cradleItemOfPoint(point, cradle);
    return {
      id: `gathering_point:${point.point_id}`,
      kind: 'gathering_point',
      name: point.display_name,
      hint: `${placeText(point.location_id)}の採取の地点`,
      facts: [
        `${placeText(point.location_id)}にある採取の地点。`,
        point.description,
        gatheredText(item, cradle)
      ],
      names_outcomes: item !== null
    };
  });
}

// A forest creature's identity opens with what it is and how its name is read; what follows is how it behaves in a
// conversation, which is direction for playing it and not taken.
function forestCreatureEntity(profile) {
  const id = requiredText(profile.character_id, 'forest creature character_id');
  const kindLabel = requiredText(profile.kind_label, `${id} kind_label`);
  const habitat = requiredText(profile.habitat, `${id} habitat`);
  const identity = /^([^。]+。)([^。「」]+「[^」]+」。)/.exec(requiredText(profile.identity, `${id} identity`));
  if (!identity) throw new Error(`library real entity ${id} identity must open with what it is and its reading`);
  if (profile.hostility !== 'none') throw new Error(`library real entity ${id} has an unknown hostility: ${profile.hostility}`);
  return {
    id: `forest_creature:${id}`,
    kind: 'forest_creature',
    name: requiredText(profile.display_name, `${id} display_name`),
    hint: `山林の${kindLabel}。${habitat}`,
    facts: [`${identity[1]}${identity[2]}`, `山林の${kindLabel}で、いる所は${habitat}。`, '人を襲わない。'],
    names_outcomes: false
  };
}

function itemEntities(items, { kind, hint, origin }) {
  return items.map((item) => {
    const id = requiredText(item.item_id, `${kind} item_id`);
    return {
      id: `${kind}:${id}`,
      kind,
      name: requiredText(item.name, `${id} name`),
      hint,
      facts: [origin, requiredText(item.description, `${id} description`)],
      names_outcomes: false
    };
  });
}

function buildLibraryRealEntities({ definitionsRoot, creatureContentRoot }) {
  const readDefinition = (filename) => JSON.parse(readFileSync(path.join(definitionsRoot, filename), 'utf8'));
  const cradle = validateStarCradleCatalog(readDefinition('star_cradle_catalog.json'));
  const locations = requiredArray(readDefinition('locations.json'), 'locations.json');
  const points = requiredArray(readDefinition('gathering_points.json').points, 'gathering_points.json points').map((point) => ({
    ...point,
    point_id: requiredText(point.point_id, 'gathering point_id'),
    display_name: requiredText(point.display_name, `${point.point_id} display_name`),
    description: requiredText(point.description, `${point.point_id} description`)
  }));
  const creatureProfiles = readdirSync(creatureContentRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((id) => JSON.parse(readFileSync(path.join(creatureContentRoot, id, 'profile.json'), 'utf8')));
  const entities = [
    ...cradleEntities(cradle, points),
    ...locationEntities(locations, points, cradle),
    ...gatheringPointEntities(points, cradle),
    ...requiredArray(creatureProfiles, 'creature profiles').map(forestCreatureEntity),
    ...itemEntities(requiredArray(readDefinition('keepsake_items.json').items, 'keepsake_items.json items'), {
      kind: 'keepsake',
      hint: 'ダンジョンの深い階で見つかる、学園生ゆかりの品',
      origin: 'ダンジョンの深い階で見つかる、学園生ゆかりの品。'
    }),
    ...itemEntities(normalizeDungeonMaterialCatalog(readDefinition('dungeon_materials.json')), {
      kind: 'dungeon_material',
      hint: 'ダンジョンの素材',
      origin: 'ダンジョンで採れる魔力の素材。'
    })
  ];
  const byId = new Map();
  for (const entity of entities) {
    if (byId.has(entity.id)) throw new Error(`library real entity id is duplicated: ${entity.id}`);
    byId.set(entity.id, Object.freeze({ ...entity, facts: Object.freeze(entity.facts) }));
  }
  return byId;
}

const realEntityById = buildLibraryRealEntities(createStorageApi().paths);

// Every real thing, in definition order.
export const LIBRARY_REAL_ENTITIES = Object.freeze([...realEntityById.values()]);

// Why `ids` is not a list of real things (at most LIBRARY_MAX_REAL_ENTITIES known ids, none repeated), or null when it is.
// The one check of the shape, shared by the selection's gate and the read request's.
export function libraryRealEntityIdsProblem(ids) {
  if (!Array.isArray(ids)) return 'entity_ids must be an array';
  if (ids.length > LIBRARY_MAX_REAL_ENTITIES) return `entity_ids must hold at most ${LIBRARY_MAX_REAL_ENTITIES} ids: got ${ids.length}`;
  const unknown = ids.find((id) => !realEntityById.has(id));
  if (unknown !== undefined) return `entity_ids names no real thing: ${JSON.stringify(unknown)}`;
  if (new Set(ids).size !== ids.length) return `entity_ids repeats an id: ${ids.join(', ')}`;
  return null;
}

// The entries of a checked id list, in its order.
export function libraryRealEntitiesOf(ids) {
  const problem = libraryRealEntityIdsProblem(ids);
  if (problem) throw new Error(`library real entities: ${problem}`);
  return ids.map((id) => realEntityById.get(id));
}
