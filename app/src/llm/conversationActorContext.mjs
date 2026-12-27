import { magicParameterDefinitions, normalizeParameters } from '../parameters.mjs';
import { createStorageApi } from '../storage.mjs';
import {
  characterAffinityPath,
  normalizeCharacterAffinityFile
} from '../affinitySchema.mjs';
import {
  homunculusAffinityPath,
  normalizeHomunculusAffinityFile
} from '../homunculusAffinity.mjs';

export const AFFINITY_CONTEXT_SCALE = '0=強い忌避・25=同級生の標準的な距離感・50=気安い相手・70=親しい友人・90以上=特別な存在';

const ACADEMY_AFFINITY_CHARACTER_ID_PATTERN = /^character_\d{3}$/;

// What happens when the magic of each element is at work, as bare physical facts. What it feels like is the speaker's.
export const MAGIC_KNOWLEDGE_ENTRIES = Object.freeze({
  light: Object.freeze({
    basic: Object.freeze({ title: '光が集まるとき', body: '明るさが一点に寄り、当たった面が温まる。' }),
    advanced: Object.freeze({ title: '光が重なるとき', body: '光の層が重なり、物の内側が透けて見える。' })
  }),
  dark: Object.freeze({
    basic: Object.freeze({ title: '影が濃くなるとき', body: '音が遠くなり、揺れていた物が静まる。' }),
    advanced: Object.freeze({ title: '影が留まるとき', body: '物の動きが途中で止まり、後で続きから戻る。' })
  }),
  fire: Object.freeze({
    basic: Object.freeze({ title: '火が起きるとき', body: '空気が乾き、近い面から熱くなる。' }),
    advanced: Object.freeze({ title: '火が続くとき', body: '炎の高さがそろい、金属が軟らかくなる。' })
  }),
  water: Object.freeze({
    basic: Object.freeze({ title: '水が集まるとき', body: '湿りが寄って流れ、触れた物の熱が下がる。' }),
    advanced: Object.freeze({ title: '水が巡るとき', body: '流れが細い隙間まで届き、濁りが押し出される。' })
  }),
  earth: Object.freeze({
    basic: Object.freeze({ title: '土が固まるとき', body: '粒が寄って隙間が減り、重く硬くなる。' }),
    advanced: Object.freeze({ title: '地の底が動くとき', body: '低い震えが伝わり、離れた石が同時に鳴る。' })
  }),
  wind: Object.freeze({
    basic: Object.freeze({ title: '風が通るとき', body: '気圧の低い方へ空気が動き、音と匂いが運ばれる。' }),
    advanced: Object.freeze({ title: '高い所の風が変わるとき', body: '耳の奥の圧が変わり、遠くの音が近く聞こえる。' })
  })
});

// How a speaker who has these facts talks about magic, stated as the speaker's own nature with no sample wording. It
// leads the facts, so they are read as what the speaker's body already knows rather than as the answer to give.
const MAGIC_KNOWLEDGE_NATURE = Object.freeze({
  title: '本人が魔法を語るとき',
  body: '魔法の話になると、本人の頭には自分の仕事や暮らしの中の一場面が浮かび、そのとき触っていた物の名や手ざわり、失敗した覚えから話が始まる。同じ現象でも、思い出す場面は人によって違う。下に書かれた現象は体が先に知っていることで、本人がそれを順に説明することはない。'
});

const BASIC_THRESHOLD = 50;
const ADVANCED_THRESHOLD = 80;

export function buildMagicKnowledgeActorContext(parameters) {
  const normalized = normalizeParameters(parameters);
  const entries = [];
  for (const definition of magicParameterDefinitions) {
    const value = normalized.magic[definition.key].value;
    if (value >= BASIC_THRESHOLD) entries.push(MAGIC_KNOWLEDGE_ENTRIES[definition.key].basic);
    if (value >= ADVANCED_THRESHOLD) entries.push(MAGIC_KNOWLEDGE_ENTRIES[definition.key].advanced);
  }
  if (entries.length === 0) return null;
  return { sections: [{ title: '魔力が働くときに起きること', entries: [MAGIC_KNOWLEDGE_NATURE, ...entries] }] };
}

function affinityContextEntry(affinityFile) {
  return {
    title: '主人公への好感度',
    body: `主人公への好感度: ${affinityFile.affinity}/100（${AFFINITY_CONTEXT_SCALE}）`
  };
}

async function buildAffinityActorContext(root, actor) {
  if (actor.kind === 'creature') return null;
  if (actor.kind === 'homunculus') {
    // A homunculus carries affinity for its creator on the same 0..100 temperature-anchor scale as the
    // academy, injected the same way; only the stored path (its own actor directory) and the opening value
    // (50, not 25) differ.
    const storage = createStorageApi({ root });
    const affinityFile = normalizeHomunculusAffinityFile(
      await storage.readJsonIfExists(homunculusAffinityPath(actor.id)),
      actor.id
    );
    return {
      sections: [{
        title: '好感度',
        entries: [affinityContextEntry(affinityFile)]
      }]
    };
  }
  if (actor.kind !== 'character') throw new Error(`unsupported dialogue actor kind for actor context: ${actor.kind}`);
  if (actor.id !== 'lina' && !ACADEMY_AFFINITY_CHARACTER_ID_PATTERN.test(actor.id)) return null;
  const storage = createStorageApi({ root });
  const affinityFile = normalizeCharacterAffinityFile(
    await storage.readJsonIfExists(characterAffinityPath(actor.id)),
    actor.id
  );
  return {
    sections: [{
      title: '好感度',
      entries: [affinityContextEntry(affinityFile)]
    }]
  };
}

export async function buildConversationActorContextSnapshot({ root, actor, profile }) {
  if (!root) throw new Error('root is required');
  if (!actor || typeof actor !== 'object') throw new Error('dialogue actor is required');
  const sections = [];
  const magicKnowledgeContext = buildMagicKnowledgeActorContext(profile?.parameters);
  if (magicKnowledgeContext) sections.push(...magicKnowledgeContext.sections);
  const affinityContext = await buildAffinityActorContext(root, actor);
  if (affinityContext) sections.push(...affinityContext.sections);
  if (sections.length === 0) return null;
  return { sections };
}

function normalizeRequiredText(value, label) {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  const text = value.trim();
  if (!text) throw new Error(`${label} must not be empty`);
  return text;
}

export function normalizeConversationActorContext(context) {
  if (context == null) return null;
  if (typeof context !== 'object' || Array.isArray(context)) {
    throw new Error('conversationActorContext must be an object');
  }
  if (!Array.isArray(context.sections)) throw new Error('conversationActorContext.sections must be an array');
  if (context.sections.length === 0) throw new Error('conversationActorContext.sections must not be empty');
  const sections = context.sections.map((section, sectionIndex) => {
    if (typeof section !== 'object' || section === null || Array.isArray(section)) {
      throw new Error(`conversationActorContext.sections[${sectionIndex}] must be an object`);
    }
    if (!Array.isArray(section.entries)) {
      throw new Error(`conversationActorContext.sections[${sectionIndex}].entries must be an array`);
    }
    if (section.entries.length === 0) {
      throw new Error(`conversationActorContext.sections[${sectionIndex}].entries must not be empty`);
    }
    return {
      title: normalizeRequiredText(section.title, `conversationActorContext.sections[${sectionIndex}].title`),
      entries: section.entries.map((entry, entryIndex) => {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          throw new Error(`conversationActorContext.sections[${sectionIndex}].entries[${entryIndex}] must be an object`);
        }
        return {
          title: normalizeRequiredText(entry.title, `conversationActorContext.sections[${sectionIndex}].entries[${entryIndex}].title`),
          body: normalizeRequiredText(entry.body, `conversationActorContext.sections[${sectionIndex}].entries[${entryIndex}].body`)
        };
      })
    };
  });
  return { sections };
}

export function renderConversationActorContext(context) {
  const normalized = normalizeConversationActorContext(context);
  if (!normalized) return null;
  return [
    '会話相手コンテキスト:',
    ...normalized.sections.flatMap((section) => [
      `${section.title}:`,
      ...section.entries.flatMap((entry) => [`- ${entry.title}:`, entry.body])
    ])
  ].join('\n');
}
