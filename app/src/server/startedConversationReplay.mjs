// The start of an errand, a study circle and an atelier conversation saves the conversation and its first line in one
// request. When only the response was lost, the same request sent again gets that saved start back instead of a refusal.

const MESSAGE_ROLES = Object.freeze(['assistant', 'user']);

function unreadableStartError(conversationId, reason) {
  const error = new Error(`the started conversation cannot be read back: ${conversationId}: ${reason}`);
  error.statusCode = 500;
  error.errorCode = 'STARTED_CONVERSATION_UNREADABLE';
  return error;
}

async function readConversationRecord({ storage, conversationId, characterId }) {
  let conversation;
  try {
    conversation = await storage.readJsonIfExists(`game_data/logs/conversations/${conversationId}.json`);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw unreadableStartError(conversationId, error.message);
  }
  if (conversation === null) throw unreadableStartError(conversationId, 'the record does not exist');
  if (conversation.id !== conversationId || conversation.character_id !== characterId) {
    throw unreadableStartError(conversationId, 'the record belongs to another conversation');
  }
  const { messages } = conversation;
  const readable = Array.isArray(messages) && messages.length > 0
    && messages.every((message) => MESSAGE_ROLES.includes(message?.role) && typeof message.content === 'string' && message.content);
  if (!readable) throw unreadableStartError(conversationId, 'the record holds no readable messages');
  return conversation;
}

// The saved conversation of the start in progress (`active`: its conversation_id and week, `characterId`: who it is
// with) when the request asks for that same start (`sameStart`) and the player has not spoken in it, or null when the
// request is to be refused: another card or partner, another week's start, a conversation the player spoke in, and one
// whose end was already accepted. A record that is missing or broken throws. Reads only; run it in the save section
// `state` was read in, so that the state and the record are of one moment of one save.
export async function readStartedConversation({ storage, state, active, characterId, sameStart }) {
  if (!sameStart || active.week !== state.elapsed_weeks) return null;
  const conversationId = active.conversation_id;
  if ((state.pending_finalizations ?? []).some((job) => job.conversation_id === conversationId)) return null;
  const conversation = await readConversationRecord({ storage, conversationId, characterId });
  if (conversation.discarded_after_work_record_id) return null;
  return conversation.messages.every((message) => message.role === 'assistant') ? conversation : null;
}
