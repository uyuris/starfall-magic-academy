// In-conversation gift delivery: the player hands a crafted alchemy item to the character they are talking
// with. Two item categories are deliverable — a `gift` raises that character's affinity by a fixed bonus,
// an `ally_boost` raises that character's per-slot parameters. Both share ONE gift gate per conversation
// (at most one delivery of either category per conversation), whose marker lives on the conversation record.
//
// The order is: generate the recipient's reaction first (the caller's LLM seam), then consume + apply
// atomically. Consumption, effect persistence, the reaction append, and the gate marker are one commit on the save
// the gift was accepted on, so a failed write puts the whole delivery back — the item is never consumed without the
// effect, and the effect is never applied without the item consumed. Every rejection (non-eligible item, not owned, already given, malformed state) fails fast
// with a structured error; there is no silent fallback.

import { consumeInventoryItems, loadInventory } from './economy.mjs';
import { DELIVERABLE_GIFT_CATEGORIES, loadGiftResolutionSources } from './auctionEffectItems.mjs';
import { applyCharacterParameterEffects } from './characterCatalog.mjs';
import { conversationGiftHandoverNarration } from './llm/conversationPipeline.mjs';
import {
  applyCharacterAffinityDelta,
  characterAffinityPath,
  GIFT_AFFINITY_KEY_SUFFIX
} from './affinityState.mjs';

// The only item categories that can be handed over in conversation. Every other category (self_boost /
// dungeon_consumable / product) is rejected here, the same way the economy `use` path rejects them: delivery is
// the single legitimate consumption route for gifts and ally boosts. The vocabulary lives with the deliverable
// merge (auctionEffectItems) so the resolver and the merged source agree on what "deliverable" means.
export const CONVERSATION_GIFT_ITEM_CATEGORIES = DELIVERABLE_GIFT_CATEGORIES;

const INVENTORY_PATH = 'game_data/player_inventory.json';

function giftError(message, statusCode, errorCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.errorCode = errorCode;
  return error;
}

function conversationLogRelativePath(conversationId) {
  return `game_data/logs/conversations/${conversationId}.json`;
}

// The affinity-delta idempotency key for a gift. It is deliberately distinct from the plain conversation id
// that the conversation-end finalization uses for its ±10 affinity judgment, so a gift's fixed bonus and the
// finalization delta are applied independently (neither blocks or double-counts the other) while each stays
// idempotent on its own key.
export function giftAffinityIdempotencyKey(conversationId) {
  const normalized = String(conversationId ?? '').trim();
  if (!normalized) throw new Error('conversationId is required for the gift affinity key');
  return `${normalized}${GIFT_AFFINITY_KEY_SUFFIX}`;
}

// True once any gift / ally-boost has been handed over in this conversation (the shared one-per-conversation
// gate). The marker is the conversation record's `gift_given` field, so the gate survives a reload and resets
// naturally when a new conversation starts.
export function conversationGiftAlreadyGiven(conversation) {
  return Object.prototype.hasOwnProperty.call(conversation ?? {}, 'gift_given') && conversation.gift_given != null;
}

// Resolves an item id to its eligible gift / ally-boost entry from the merged deliverable source (alchemy gift +
// ally_boost and auction gift treasure items). A truly unknown id — one that is not a known effect-bearing catalog
// item at all — is `GIFT_ITEM_UNKNOWN`; a known effect item whose category is not deliverable (self_boost /
// dungeon_consumable / product) is `GIFT_ITEM_NOT_ELIGIBLE`. Both are 400.
export async function resolveGiftItem({ root, itemId }) {
  const normalizedItemId = String(itemId ?? '').trim();
  if (!normalizedItemId) throw giftError('item_id is required', 400, 'GIFT_ITEM_ID_REQUIRED');
  const { deliverable, knownEffectItemIds } = await loadGiftResolutionSources({ root });
  const item = deliverable.find((candidate) => candidate.item_id === normalizedItemId);
  if (item) return item;
  if (knownEffectItemIds.has(normalizedItemId)) {
    throw giftError(`item is not a deliverable gift: ${normalizedItemId}`, 400, 'GIFT_ITEM_NOT_ELIGIBLE');
  }
  throw giftError(`unknown gift item: ${normalizedItemId}`, 400, 'GIFT_ITEM_UNKNOWN');
}

// The index of the recipient's reaction to this conversation's gift in its messages, or -1 when no gift was given. The
// delivery appends the hand-over narration and the reaction together, and the reaction carries no expression: it is the
// first reply without one that directly follows the narration naming the given item.
export async function giftReactionMessageIndex({ root, conversation }) {
  if (!conversationGiftAlreadyGiven(conversation)) return -1;
  const item = await resolveGiftItem({ root, itemId: conversation.gift_given.item_id });
  const narration = conversationGiftHandoverNarration({ itemName: item.name });
  return conversation.messages.findIndex((message, index, messages) => message.role === 'assistant'
    && !Object.hasOwn(message, 'expression')
    && messages[index - 1]?.role === 'user'
    && messages[index - 1].content === narration);
}

// Fail-fast ownership pre-check so an unowned item is rejected (400) before the LLM reaction is generated.
export async function assertGiftItemOwned({ root, itemId }) {
  const inventory = await loadInventory({ root });
  const owned = (inventory.items ?? []).find((entry) => entry.item_id === itemId)?.quantity ?? 0;
  if (owned < 1) throw giftError(`gift item is not owned: ${itemId}`, 400, 'GIFT_ITEM_NOT_OWNED');
}

// The file that holds what the item raises in the recipient: the affinity for a gift, the per-slot parameters for an
// ally_boost.
function giftEffectPath({ item, characterId }) {
  return item.category === 'gift'
    ? characterAffinityPath(characterId)
    : `game_data/characters/${characterId}/parameters.json`;
}

// Applies the item's effect. Gift raises the recipient's affinity (independent idempotency key); ally_boost raises the
// recipient's per-slot parameters.
async function applyGiftEffect({ root, item, conversationId, characterId }) {
  if (item.category === 'gift') {
    const applied = await applyCharacterAffinityDelta({
      root,
      characterId,
      conversationId: giftAffinityIdempotencyKey(conversationId),
      conversationDelta: item.affinity_bonus,
      buddyDelta: 0,
      enemyDelta: 0
    });
    return {
      affinity_before: applied.before_affinity,
      affinity_after: applied.after_affinity,
      bonus: item.affinity_bonus
    };
  }
  const applied = await applyCharacterParameterEffects({
    root,
    characterId,
    parameterEffects: item.parameter_effects
  });
  return { parameter_effects: applied.effects };
}

// Delivers the item on `save` (server/conversationTurnExclusion.mjs captureSave) in one commit: judges the gate and the
// ownership on the save as it is now, applies the effect, appends the hand-over narration + reaction to the conversation
// record with the shared gift gate, and consumes one unit. A failure anywhere puts every file back, so no partial state
// survives and the same gift can be given again. `state` is the runtime state the delivery left.
export async function applyConversationGift({
  save,
  item,
  conversationId,
  characterId,
  reactionText,
  handoverNarration,
  now
}) {
  if (!save) throw new Error('save is required');
  const reaction = String(reactionText ?? '').trim();
  if (!reaction) throw new Error('reactionText is required');
  const narration = String(handoverNarration ?? '').trim();
  if (!narration) throw new Error('handoverNarration is required');
  const timestamp = String(now ?? '').trim();
  if (!timestamp) throw new Error('now is required');
  const { root, storage } = save;
  const conversationRelativePath = conversationLogRelativePath(conversationId);

  return await save.commit(async () => {
    const conversation = await storage.readJson(conversationRelativePath);
    if (conversationGiftAlreadyGiven(conversation)) {
      throw giftError('a gift has already been given in this conversation', 409, 'GIFT_ALREADY_GIVEN');
    }
    if (conversation.discarded_after_work_record_id) {
      throw giftError('the active conversation is already finalized', 409, 'GIFT_CONVERSATION_FINALIZED');
    }
    await assertGiftItemOwned({ root, itemId: item.item_id });

    const effect = await applyGiftEffect({ root, item, conversationId, characterId });
    await storage.writeJson(conversationRelativePath, {
      ...conversation,
      updated_at: timestamp,
      gift_given: { item_id: item.item_id, category: item.category, given_at: timestamp },
      messages: [
        ...(conversation.messages ?? []),
        { role: 'user', content: narration },
        { role: 'assistant', content: reaction }
      ]
    });
    const { inventory } = await consumeInventoryItems({
      root,
      storage,
      itemCosts: [{ item_id: item.item_id, quantity: 1 }],
      moneyCost: 0,
      rewards: []
    });
    return { effect, inventory, state: await storage.readJson('game_data/runtime_state.json') };
  }, { undo: [giftEffectPath({ item, characterId }), conversationRelativePath, INVENTORY_PATH] });
}
