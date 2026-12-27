// The academy people the player names in a conversation, and the one line of facts each brings to the partner's prompt. The
// partner's prompt holds nothing about anyone else, so without these lines the model draws the person from the sound
// of the name.

import { listSelectableCharacterChoices, selectableCharacterPromptProfile } from '../characterCatalog.mjs';
import { buildNamedCharacterFacts } from '../routingHubContextSnapshot.mjs';
import { createStorageApi } from '../storage.mjs';
import { characterNameTokens, nameCallIndex } from './loungeParticipants.mjs';

// The most people one turn brings facts for; the ones named in the newest turns are kept.
export const MENTIONED_CHARACTER_LIMIT = 5;
// How many turns back a named person still brings facts, so a partner asked about 「あの人」 keeps to who they are.
const MENTION_LOOKBACK_TURNS = 3;

// Play never changes a name, so the whole roster's names are read once per process and held by the authored content they
// come from; a turn then reads only the people it names. The read is held from its start and dropped when it fails.
const heldRosters = new Map();

async function academyRoster(root) {
  const { characterContentRoot } = createStorageApi({ root }).paths;
  if (!heldRosters.has(characterContentRoot)) heldRosters.set(characterContentRoot, listSelectableCharacterChoices({ root }));
  const reading = heldRosters.get(characterContentRoot);
  try {
    return await reading;
  } catch (error) {
    if (heldRosters.get(characterContentRoot) === reading) heldRosters.delete(characterContentRoot);
    throw error;
  }
}

// The ids of the roster people the texts name, each once: the texts in the order given, and within one text in the order
// the names first appear. A full name always counts; a given name counts only when nobody else in the whole roster has
// it, so a shared one names nobody. roster is [{ id, display_name }].
export function mentionedCharacterIds({ texts, roster, excludedIds = [] }) {
  const rosterTokens = roster.map(({ id, display_name: displayName }) => {
    const [fullName, givenName = null] = characterNameTokens(displayName);
    return { id, fullName, givenName };
  });
  const holdersOfGivenName = new Map();
  for (const { givenName } of rosterTokens) {
    holdersOfGivenName.set(givenName, (holdersOfGivenName.get(givenName) ?? 0) + 1);
  }
  const excluded = new Set(excludedIds);
  const candidates = rosterTokens
    .filter(({ id }) => !excluded.has(id))
    .map(({ id, fullName, givenName }) => ({
      id,
      tokens: givenName !== null && holdersOfGivenName.get(givenName) === 1 ? [fullName, givenName] : [fullName]
    }));
  const named = texts.flatMap((text) => candidates
    .map(({ id, tokens }) => {
      const indexes = tokens.map((token) => nameCallIndex(text, token)).filter((index) => index >= 0);
      return { id, index: indexes.length > 0 ? Math.min(...indexes) : -1 };
    })
    .filter(({ index }) => index >= 0)
    .sort((a, b) => a.index - b.index)
    .map(({ id }) => id));
  return [...new Set(named)].slice(0, MENTIONED_CHARACTER_LIMIT);
}

// The people whose facts the hub context already states: the partners of the latest conversation. The buddy and the
// rivals stand there by name alone, so they are not among them.
function characterIdsWithHubFacts(routingHubContext) {
  const recent = routingHubContext?.recent_conversation_context;
  if (!recent) return [];
  const partners = recent.kind === 'lounge_conversation' ? recent.participants : [recent];
  return partners.filter((partner) => partner.character_facts !== null).map((partner) => partner.character_id);
}

// The player's lines that can name someone, newest first: this turn's utterance (null when the turn has none) and the
// player's lines of the turns right before it in the same conversation.
function playerLinesNewestFirst({ playerInput, currentConversation }) {
  const earlier = currentConversation
    .filter((message) => message.role === 'user')
    .slice(-MENTION_LOOKBACK_TURNS)
    .map((message) => message.content)
    .reverse();
  return playerInput === null ? earlier : [playerInput, ...earlier];
}

// [{ character_name, character_facts }] for the people the player named in this turn or the few before it, for a partner
// who lives at the academy. A homunculus and a creature know none of its people. currentConversation is the messages of
// this conversation before the turn.
export async function buildMentionedCharacterFacts({ root, actor, playerInput, currentConversation, routingHubContext }) {
  if (actor.kind !== 'character') return [];
  const ids = mentionedCharacterIds({
    texts: playerLinesNewestFirst({ playerInput, currentConversation }),
    roster: await academyRoster(root),
    excludedIds: [actor.id, ...characterIdsWithHubFacts(routingHubContext)]
  });
  return await Promise.all(ids.map(async (characterId) => {
    const profile = await selectableCharacterPromptProfile({ root, characterId });
    return { character_name: profile.display_name, character_facts: buildNamedCharacterFacts(profile) };
  }));
}
