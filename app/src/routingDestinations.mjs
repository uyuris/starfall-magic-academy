import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createStorageApi } from './storage.mjs';
import { HOMUNCULUS_SYNTHESIS_REQUIRED_MATERIAL_TOTAL } from './homunculusUnlock.mjs';

// The places the 学園マップ holds, built once per process from the product definitions (locations.json の
// field 舞台, gathering_points.json の採取の地点, shop_catalog.json の購買の名). The map shows two regions; a
// location of any other region, a gathering point on a location the map does not show, or a missing shop name
// is a broken definition and fails fast at load. Event-screen locations are 出来事の舞台, not map places.
const ACADEMY_MAP_REGION_LABELS = Object.freeze({ academy: '学園', sanrin: '山林' });

function readDefinitionJson(definitionsRoot, filename) {
  return JSON.parse(readFileSync(path.join(definitionsRoot, filename), 'utf8'));
}

function requiredDefinitionString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function buildAcademyMapPlaces(definitionsRoot) {
  const locations = readDefinitionJson(definitionsRoot, 'locations.json');
  const gathering = readDefinitionJson(definitionsRoot, 'gathering_points.json');
  const shop = readDefinitionJson(definitionsRoot, 'shop_catalog.json');
  if (!Array.isArray(locations)) throw new Error('locations.json must be an array');
  if (!Array.isArray(gathering?.points)) throw new Error('gathering_points.json points must be an array');
  const regions = Object.entries(ACADEMY_MAP_REGION_LABELS).map(([id, label]) => ({ id, label, locations: [] }));
  const regionById = new Map(regions.map((region) => [region.id, region]));
  const locationById = new Map();
  for (const location of locations) {
    const id = requiredDefinitionString(location?.id, 'location id');
    if (location.screen !== 'field') continue;
    const region = regionById.get(location.region);
    if (!region) throw new Error(`academy map location ${id} has a region the map does not show: ${location.region}`);
    const place = {
      id,
      display_name: requiredDefinitionString(location.display_name, `location ${id} display_name`),
      region_label: region.label,
      gathering_point_names: []
    };
    region.locations.push(place);
    locationById.set(id, place);
  }
  for (const point of gathering.points) {
    const pointId = requiredDefinitionString(point?.point_id, 'gathering point_id');
    const place = locationById.get(point.location_id);
    if (!place) throw new Error(`gathering point ${pointId} stands on a location the academy map does not show: ${point.location_id}`);
    place.gathering_point_names.push(requiredDefinitionString(point.display_name, `gathering point ${pointId} display_name`));
  }
  return {
    regions,
    locationById,
    shop_name: requiredDefinitionString(shop?.shop_name, 'shop_catalog.json shop_name')
  };
}

const { definitionsRoot } = createStorageApi().paths;
const academyMapPlaces = buildAcademyMapPlaces(definitionsRoot);

// The map place of a field location id, as its region label and display name. An id the map does not show throws.
export function academyMapPlaceOfLocation(locationId) {
  const place = academyMapPlaces.locationById.get(locationId);
  if (!place) throw new Error(`location is not an academy map place: ${locationId}`);
  return { region_label: place.region_label, display_name: place.display_name };
}

// Every place the academy map holds, flattened in definition order (for collation against the definitions).
export function academyMapPlaceList() {
  return academyMapPlaces.regions.flatMap((region) => region.locations.map((place) => ({
    region_label: region.label,
    location_id: place.id,
    display_name: place.display_name,
    gathering_point_names: [...place.gathering_point_names]
  })));
}

function renderAcademyMapDescription(places) {
  const regionLines = places.regions.map((region) => (
    `${region.label}（${region.locations.map((place) => place.display_name).join('、')}）`
  ));
  const gatheringLines = places.regions.flatMap((region) => region.locations
    .filter((place) => place.gathering_point_names.length > 0)
    .map((place) => `${region.label}の${place.display_name}（${place.gathering_point_names.join('、')}）`));
  return [
    '学園内と山林の場所を選んで、そこにいるキャラクターと会って話したり、採取の地点で素材を採ったり、購買で品を売り買いしたりする。',
    '特定のキャラクターと話すには、学園マップでその人のいる場所を選ぶ。',
    `学園マップにある場所: ${regionLines.join('。')}。`,
    `採取の地点: ${gatheringLines.join('、')}。`,
    `購買: ${places.shop_name}。`
  ].join('');
}

export const ACADEMY_MAP_DESTINATION_ID = 'academy-map';

function academyMapRegionPlaces(regionId) {
  const { label, locations } = academyMapPlaces.regions.find((region) => region.id === regionId);
  const gathering = locations
    .filter((place) => place.gathering_point_names.length > 0)
    .map((place) => `${place.display_name}（${place.gathering_point_names.join('、')}）`);
  return [
    `${label}にある場所: ${locations.map((place) => place.display_name).join('、')}。`,
    ...(gathering.length > 0 ? [`採取の地点: ${gathering.join('、')}。`] : [])
  ].join('');
}

// The two sides of the academy map as the destination judgment's table offers them: one answer per region, so the one
// judgment settles which side the map opens on. An answer is read back as the catalog's academy-map plus the region
// (parseRoutingDestinationAnswer); it is never a destination id of its own.
const ACADEMY_MAP_CHOICES = Object.freeze([
  Object.freeze({
    answer: 'academy-map',
    map_region: 'academy',
    label: '学園マップ（学園）',
    description: [
      '学園内の場所を選んで、そこにいる生徒や教師と会って話したり、購買で品を売り買いしたりする。',
      '学園の特定のキャラクターと話すには、学園マップでその人のいる場所を選ぶ。',
      academyMapRegionPlaces('academy'),
      `購買: ${academyMapPlaces.shop_name}。`
    ].join('')
  }),
  Object.freeze({
    answer: 'sanrin-map',
    map_region: 'sanrin',
    label: '学園マップ（山林）',
    description: `山林の場所を選んで、そこにいる森の生き物と会ったり、採取の地点で素材や卵を採ったりする。${academyMapRegionPlaces('sanrin')}`
  })
]);

export function isAcademyMapRegion(region) {
  return Object.hasOwn(ACADEMY_MAP_REGION_LABELS, region);
}

// The academy map facility where a destination's activity takes place, by the display name the map shows. The guide's
// material and the destination judgment both read it. A name the map does not hold fails fast at load.
function academyMapFacility(displayName) {
  const held = academyMapPlaces.regions.some((region) => region.locations.some((place) => place.display_name === displayName));
  if (!held) throw new Error(`routing destination facility is not an academy map place: ${displayName}`);
  return displayName;
}

// What a synthesis takes, told alike by the destination's description and the guide's material.
export function renderHomunculusSynthesisCost() {
  return `ダンジョンの魔力素材を種類も階級も問わず合計ちょうど${HOMUNCULUS_SYNTHESIS_REQUIRED_MATERIAL_TOTAL}個注いで、自分だけのホムンクルスを錬成する。お金はかからない。`;
}

// What a study circle gives, told alike by the destination's description and the guide's material. moneyBands is the
// { early, middle, late } activity grant bands ({ min, max } in G).
export function renderStudyCircleReward(moneyBands) {
  const range = ({ min, max }) => `${min}〜${max} G`;
  return `会話で研究会の目的を達成すると、対応する鍛錬単位のパラメーター上昇に加えて、時期に応じた活動助成金（序盤${range(moneyBands.early)}、中盤${range(moneyBands.middle)}、終盤${range(moneyBands.late)}）を得る。達成しなければ報酬は無い。`;
}

// The activity grant bands of study_circle_types.json, read here and not through routingStudyCircle.mjs, which imports
// this module in turn.
function readStudyCircleMoneyBands() {
  const bands = readDefinitionJson(definitionsRoot, 'study_circle_types.json').reward_money_bands;
  for (const stage of ['early', 'middle', 'late']) {
    const { min, max } = bands?.[stage] ?? {};
    if (!Number.isInteger(min) || !Number.isInteger(max) || min <= 0 || min > max) {
      throw new Error(`study_circle_types.json reward_money_bands.${stage} must hold positive integers min <= max`);
    }
  }
  return bands;
}

export const routingDestinations = Object.freeze([
  Object.freeze({
    id: ACADEMY_MAP_DESTINATION_ID,
    label: '学園マップ',
    description: renderAcademyMapDescription(academyMapPlaces)
  }),
  Object.freeze({
    id: 'training',
    label: '鍛錬',
    facility: academyMapFacility('魔法訓練場'),
    description: '六つの行動で一週間の鍛錬を進めて、魔法習熟度と基礎能力のパラメーターを増減させる。'
  }),
  Object.freeze({
    id: 'dungeon',
    label: 'ダンジョン',
    description: '自動生成ダンジョンで探索と戦闘に臨み、パラメーターを鍛えて持ち帰りの報酬を得る。'
  }),
  Object.freeze({
    id: 'errand',
    label: '依頼',
    description: '学外・学内の小さな依頼を1件引き受けて一週間を費やす。依頼主との会話を経て、所持金の報酬を得る。'
  }),
  Object.freeze({
    id: 'alchemy',
    label: '調合',
    facility: academyMapFacility('錬金術実習室'),
    description: '調合室にこもって、常設のレシピブックから素材と所持金をまかなえるものを滞在中に何度でも調合する。できあがる品は贈り物・仲間強化・自分用強化・消耗品・換金品のいずれかで、そのまま所持品に加わる。'
  }),
  Object.freeze({
    id: 'study_circle',
    label: '研究会',
    description: `週替わりの研究テーマから1件を選び、主催キャラクターと会話する。${renderStudyCircleReward(readStudyCircleMoneyBands())}`
  }),
  Object.freeze({
    id: 'workshop',
    label: '工房',
    facility: academyMapFacility('魔道具工房'),
    description: '学園の工房で、ダンジョンで集めた属性素材と所持金を使って武器や護符を作成する。腕前と素材の階級に応じた出来栄えで仕上がった装備は、ダンジョンの戦闘値に反映される。手持ちの一点物を一段上の階級へ打ち直すこともできる。打ち直しで出来栄えが下がることはない。'
  }),
  Object.freeze({
    id: 'library',
    label: '大書庫',
    facility: academyMapFacility('大図書館の閲覧ホール'),
    description: '学園の大書庫にこもって、読みたいテーマの本を探して読む。世界のロアに触れて断片を収蔵庫に残すだけの一週間で、パラメーターや習熟度は動かない。'
  }),
  Object.freeze({
    id: 'arena',
    label: '闘技会',
    facility: academyMapFacility('決闘場'),
    description: '学園公認の武闘催事に出場する。週替わりの16枠トーナメントに一人・二人・バディー観戦のいずれかで臨む。実戦の戦闘で勝ち抜いて、賞金と素材を得る。'
  }),
  Object.freeze({
    id: 'auction',
    label: '競売場',
    description: '宵に開かれる競売の夜会に足を運ぶ。週替わりの三つの品を、オークションマスターの司会のもとで居合わせた客と競り合う。上乗せ額を積んで、武器・護符・貴重品・愛玩の品や生き物を落札する。来場ごとに手持ちの品を一つ出品して、客たちの競りに委ねることもできる。'
  }),
  Object.freeze({
    id: 'lounge',
    label: '談話室',
    facility: academyMapFacility('寮の談話室'),
    description: '寮の談話室に立ち寄って、居合わせた学友三人と車座になって他愛のない語らいに加わる。相手一人と向き合う会話ではなく、複数人での掛け合いを楽しむ一週間。'
  }),
  Object.freeze({
    id: 'concert_hall',
    label: '奏楽堂',
    facility: academyMapFacility('音楽室'),
    description: '学園の奏楽堂に常駐する楽師を訪ねて、いまの気分や思い浮かぶ景色を言葉で伝えて一曲を作ってもらう。出来上がった曲はその場で演奏されたあと収蔵棚に残って、いつでも再演できる。曲を聴いて過ごす一週間で、パラメーターや習熟度は動かない。'
  }),
  Object.freeze({
    id: 'homunculus',
    label: '錬成室',
    description: `学園の建前の外にある錬成室にこもって、${renderHomunculusSynthesisCost()}生まれた子は錬成室に住んで、会いに行けば言葉を交わせる。`
  }),
  Object.freeze({
    id: 'title',
    label: '区切りをつける',
    description: '今日はここまでにして一区切りをつけて、タイトル画面へ戻る。主人公が「区切りをつけたい」「今日はここまで」と切り上げる意図を見せたときに選ぶ。この行き先だけは一週間を進めない中立な退出で、次の再開は同じ週から続く。'
  })
]);

// Gated destinations: catalog members that never appear in the candidate set by default (fail-closed). They
// are added back only when an explicit unlock signal (derived from player parameters at hub-context build
// time) lists them. `homunculus`（錬成室）is unlocked once any magic proficiency reaches its threshold — the
// same fail-closed 高位閾値 shape as the禁書 gate: the existence is not even offered until earned.
export const GATED_ROUTING_DESTINATION_IDS = Object.freeze(new Set(['homunculus']));

export function isGatedRoutingDestination(destinationId) {
  return GATED_ROUTING_DESTINATION_IDS.has(destinationId);
}

export function validateRoutingDestinations(destinations) {
  if (!Array.isArray(destinations)) throw new Error('routing destinations must be an array');
  if (destinations.length === 0) throw new Error('routing destinations must not be empty');
  const seenIds = new Set();
  const seenLabels = new Set();
  const seenDescriptions = new Set();
  return destinations.map((destination) => {
    if (!destination || typeof destination !== 'object') throw new Error('routing destination must be an object');
    const id = String(destination.id ?? '').trim();
    const label = String(destination.label ?? '').trim();
    const description = String(destination.description ?? '').trim();
    if (!id) throw new Error('routing destination.id is required');
    if (!label) throw new Error(`routing destination.label is required: ${id}`);
    if (!description) throw new Error(`routing destination.description is required: ${id}`);
    if (seenIds.has(id)) throw new Error(`routing destination.id must be unique: ${id}`);
    if (seenLabels.has(label)) throw new Error(`routing destination.label must be unique: ${label}`);
    if (seenDescriptions.has(description)) throw new Error(`routing destination.description must be unique: ${id}`);
    seenIds.add(id);
    seenLabels.add(label);
    seenDescriptions.add(description);
    if (destination.facility === undefined) return { id, label, description };
    return { id, label, description, facility: requiredDefinitionString(destination.facility, `routing destination.facility ${id}`) };
  });
}

// The rows of the destination judgment's table for a candidate set of catalog destinations: `id` is the answer the
// judgment gives, `destination` the catalog destination it stands for, `map_region` the academy map's side (null for
// every other destination). The academy map takes one row per side; every other destination is its own row.
export function routingDestinationChoices(destinations) {
  return validateRoutingDestinations(destinations).flatMap((destination) => (
    destination.id === ACADEMY_MAP_DESTINATION_ID
      ? ACADEMY_MAP_CHOICES.map(({ answer, map_region, label, description }) => ({ id: answer, label, description, destination, map_region }))
      : [{ ...destination, destination, map_region: null }]
  ));
}

// Reads the judgment's answer against the rows it was offered: { destination, map_region }, or null for none.
export function parseRoutingDestinationAnswer(answer, choices) {
  const raw = String(answer ?? '').trim();
  if (!raw) throw new Error('routing destination answer is required');
  if (raw.toLowerCase() === 'none') return null;
  const choice = choices.find(({ id }) => id === raw);
  if (!choice) throw new Error(`unknown routing destination: ${raw}`);
  return { destination: choice.destination, map_region: choice.map_region };
}

export function buildRoutingDestinationNarration(destination) {
  const [normalizedDestination] = validateRoutingDestinations([destination]);
  return `行き先は${normalizedDestination.label}に決まった。${normalizedDestination.description}`;
}
