import { publish } from '../websocket/pubsub.js';
import { attachPeople } from '../../../../shared/iam/people.js';
import prisma from '../config/database.js';

/**
 * Emit a real-time event to all WebSocket clients subscribed to a conversation.
 * This bridges the REST API → WebSocket pipeline.
 *
 * Called from controllers/services after a successful DB mutation.
 */

export async function emitMessageCreated(message) {
  await attachPeople(prisma, message); // sender (and replyTo.sender) from the IACMS directory
  await publish({
    type: 'MESSAGE_CREATED',
    conversationId: message.conversationId,
    participantUserIds: message.participantUserIds || [],
    data: {
      id: message.id,
      conversationId: message.conversationId,
      senderId: message.senderId,
      clientMessageId: message.clientMessageId,
      sender: message.sender,
      messageType: message.messageType,
      content: message.content,
      replyToId: message.replyToId,
      replyTo: message.replyTo,
      attachments: message.attachments,
      createdAt: message.createdAt,
    },
  });
}

export async function emitConversationCreated(conversation, participantUserIds = []) {
  await publish({
    type: 'CONVERSATION_CREATED',
    conversationId: conversation.id,
    participantUserIds,
    data: conversation,
  });
}

export async function emitConversationUpdated(conversation, participantUserIds = []) {
  const pIds = participantUserIds.length
    ? participantUserIds
    : conversation.participants?.map((p) => p.userId) || [];

  await publish({
    type: 'CONVERSATION_UPDATED',
    conversationId: conversation.id,
    participantUserIds: pIds,
    data: conversation,
  });
}

export async function emitConversationDeleted({ conversationId, participantUserIds = [] }) {
  await publish({
    type: 'CONVERSATION_DELETED',
    conversationId,
    participantUserIds,
    data: { conversationId },
  });
}

export async function emitMessageUpdated(message) {
  await publish({
    type: 'MESSAGE_UPDATED',
    conversationId: message.conversationId,
    data: {
      id: message.id,
      conversationId: message.conversationId,
      content: message.content,
      editedAt: message.editedAt,
    },
  });
}

export async function emitMessageDeleted({ messageId, conversationId, deletedBy }) {
  await publish({
    type: 'MESSAGE_DELETED',
    conversationId,
    data: { messageId, conversationId, deletedBy },
  });
}

export async function emitReactionAdded({ conversationId, messageId, userId, emoji }) {
  await publish({
    type: 'REACTION_ADDED',
    conversationId,
    data: { messageId, userId, emoji },
  });
}

export async function emitReactionRemoved({ conversationId, messageId, userId, emoji }) {
  await publish({
    type: 'REACTION_REMOVED',
    conversationId,
    data: { messageId, userId, emoji },
  });
}

export async function emitReadReceipt({ conversationId, userId, messageId }) {
  await publish({
    type: 'READ_RECEIPT',
    conversationId,
    data: { conversationId, userId, lastReadMessageId: messageId },
  });
}

export async function emitParticipantAdded({ conversationId, participant }) {
  await publish({
    type: 'PARTICIPANT_ADDED',
    conversationId,
    data: { conversationId, participant },
  });
}

export async function emitParticipantRemoved({ conversationId, userId }) {
  await publish({
    type: 'PARTICIPANT_REMOVED',
    conversationId,
    data: { conversationId, userId },
  });
}

export async function emitMessagePinned({ conversationId, messageId, pinnedBy, message }) {
  await publish({
    type: 'MESSAGE_PINNED',
    conversationId,
    data: { conversationId, messageId, pinnedBy, message },
  });
}

export async function emitMessageUnpinned({ conversationId, unpinnedBy }) {
  await publish({
    type: 'MESSAGE_UNPINNED',
    conversationId,
    data: { conversationId, unpinnedBy },
  });
}
