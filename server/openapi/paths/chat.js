import { op, idParam, withCaseReasons } from '../helpers.js';

const loose = { type: 'object', additionalProperties: true };
const json = (required = false) => ({ required, description: 'JSON request body', content: { 'application/json': { schema: loose } } });
const bin = (desc) => ({ required: true, description: desc, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } });
const R = (extra = {}) => ({
  200: { description: 'Successful response' },
  400: { $ref: '#/components/responses/BadRequest' },
  401: { $ref: '#/components/responses/Unauthorized' },
  403: { $ref: '#/components/responses/Forbidden' },
  ...extra,
  500: { $ref: '#/components/responses/InternalServerError' },
});
const q = (name, description, schema = { type: 'string' }) => ({ name, in: 'query', required: false, description, schema });

export function chatPaths() {
  const tag = 'Chat';
  const id = [idParam('id')];
  return withCaseReasons('chat', {
    '/api/v1/chat/conversations/{id}': { patch: '`invalid_id` (400) when the conversation id is not a positive integer' },
    '/api/v1/chat/conversations/{id}/messages': {
      get: '`invalid_id` (400) when the conversation id is not a positive integer',
      post: '`invalid_id` (400) when the conversation id is not a positive integer',
    },
    '/api/v1/chat/conversations/{id}/read': { post: '`invalid_id` (400) when the conversation id is not a positive integer' },
    '/api/v1/chat/messages/{id}': {
      patch: '`invalid_id` (400) when the message id is not a positive integer',
      delete: '`invalid_id` (400) when the message id is not a positive integer',
    },
    '/api/v1/chat/messages/{id}/reactions': { post: '`invalid_id` (400) when the message id is not a positive integer' },
    '/api/v1/chat/attachments/{id}': { get: '`invalid_id` (400) when the attachment id is not a positive integer; `attachment_missing` (404) when the stored file is gone' },
  }, {
    '/api/v1/chat/events': {
      get: op({ summary: 'Family chat live event stream', tag, description: 'Server-sent events stream of new messages, edits, reactions and read receipts for the conversations the caller belongs to.' }),
    },
    '/api/v1/chat/members': {
      get: op({ summary: 'List household members available for chat', tag }),
    },
    '/api/v1/chat/unread-count': {
      get: op({ summary: 'Unread chat message count of the caller', tag }),
    },
    '/api/v1/chat/conversations': {
      get: op({ summary: 'List conversations of the caller', tag }),
    },
    '/api/v1/chat/conversations/direct': {
      post: op({ summary: 'Open or create a direct conversation', tag, stateChanging: true, requestBody: json(true), responses: R({ 201: { description: 'Conversation opened' } }) }),
    },
    '/api/v1/chat/conversations/group': {
      post: op({ summary: 'Create a group conversation', tag, stateChanging: true, requestBody: json(true), responses: R({ 201: { description: 'Group created' } }) }),
    },
    '/api/v1/chat/conversations/{id}': {
      patch: op({ summary: 'Rename a group or change its members', tag, stateChanging: true, params: id, requestBody: json(), responses: R() }),
    },
    '/api/v1/chat/conversations/{id}/messages': {
      get: op({ summary: 'List messages of a conversation', tag, params: [...id, q('before', 'Load messages older than this message id'), q('limit', 'Maximum number of messages')], responses: R() }),
      post: op({ summary: 'Send a message, optionally with attachments', tag, stateChanging: true, params: id, requestBody: json(true), responses: R({ 201: { description: 'Message sent' } }) }),
    },
    '/api/v1/chat/conversations/{id}/read': {
      post: op({ summary: 'Mark a conversation as read', tag, stateChanging: true, params: id, responses: R() }),
    },
    '/api/v1/chat/messages/{id}': {
      patch: op({ summary: 'Edit own message', tag, stateChanging: true, params: id, requestBody: json(true), responses: R() }),
      delete: op({ summary: 'Delete own message', tag, stateChanging: true, params: id, responses: R() }),
    },
    '/api/v1/chat/messages/{id}/reactions': {
      post: op({ summary: 'Toggle an emoji reaction on a message', tag, stateChanging: true, params: id, requestBody: json(true), responses: R() }),
    },
    '/api/v1/chat/attachments/{id}': {
      get: op({ summary: 'Download a chat attachment', tag, params: id, responses: R() }),
    },
  });
}
