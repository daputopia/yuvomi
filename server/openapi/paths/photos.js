import { op, idParam, withCaseReasons } from '../helpers.js';

const loose = { type: 'object', additionalProperties: true };
const json = (required = false) => ({ required, description: 'JSON request body', content: { 'application/json': { schema: loose } } });
/** @param {string} desc */
const bin = (desc) => ({ required: true, description: desc, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } });
const R = (extra = {}) => ({
  200: { description: 'Successful response' },
  400: { $ref: '#/components/responses/BadRequest' },
  401: { $ref: '#/components/responses/Unauthorized' },
  403: { $ref: '#/components/responses/Forbidden' },
  ...extra,
  500: { $ref: '#/components/responses/InternalServerError' },
});
/** @param {string} name @param {string} description @param {object} [schema] */
const q = (name, description, schema = { type: 'string' }) => ({ name, in: 'query', required: false, description, schema });

export function photosPaths() {
  const tag = 'Photos';
  const id = [idParam('id')];
  const albumId = [{ name: 'albumId', in: 'path', required: true, description: 'Album ID, or `favorites` or `recent` for the virtual albums', schema: { type: 'string' } }];
  return withCaseReasons('photos', {
    '/api/v1/photos/albums/{albumId}': {
      patch: '`not_album_owner` (403) when the caller is neither the album creator nor an admin',
      delete: '`not_album_owner` (403) when the caller is neither the album creator nor an admin',
    },
    '/api/v1/photos/{id}/thumbnail': { put: '`not_photo_owner` (403) when the caller is neither the uploader nor an admin' },
    '/api/v1/photos/{id}': {
      patch: '`not_photo_owner` (403) when the caller is neither the uploader nor an admin',
      delete: '`not_photo_owner` (403) when the caller is neither the uploader nor an admin',
    },
    '/api/v1/photos/{id}/favorite': { post: '`user_account_required` (403) for a caller without a user account' },
    '/api/v1/photos/{id}/reactions': { post: '`user_account_required` (403) for a caller without a user account' },
    '/api/v1/photos/{id}/comments': { post: '`user_account_required` (403) for a caller without a user account' },
    '/api/v1/photos/{id}/comments/{commentId}': { delete: '`not_comment_author` (403) when the caller is neither the comment author nor an admin' },
    '/api/v1/photos/albums/{albumId}/upload': { post: '`photo_file_too_large` (413) above PHOTO_MAX_FILE_MB; `photo_storage_quota_exceeded` (507) when the storage limit is reached; `unsupported_media_type` (415) for a file that is not an accepted image or video' },
    '/api/v1/photos/storage/limit': { put: '`env_locked` (409) while PHOTO_STORAGE_LIMIT_MB fixes the limit' },
  }, {
    '/api/v1/photos/albums': {
      get: op({ summary: 'List photo albums', tag }),
      post: op({ summary: 'Create a photo album', tag, stateChanging: true, requestBody: json(true), responses: R({ 201: { description: 'Album created' } }) }),
    },
    '/api/v1/photos/albums/{albumId}': {
      patch: op({ summary: 'Rename an album or change its description or cover', tag, stateChanging: true, params: albumId, requestBody: json(), responses: R() }),
      delete: op({ summary: 'Delete an album and its photos', tag, stateChanging: true, params: albumId, responses: R() }),
    },
    '/api/v1/photos/recent': { get: op({ summary: 'Recently uploaded photos', tag, params: [q('limit', 'Maximum number of photos')] }) },
    '/api/v1/photos/albums/{albumId}/items': { get: op({ summary: 'List photos of an album', tag, params: [...albumId, q('favorites', 'Only favourites'), q('limit', 'Page size'), q('offset', 'Page offset')] }) },
    '/api/v1/photos/albums/{albumId}/upload': {
      post: op({ summary: 'Upload a photo or video to an album', tag, stateChanging: true, params: albumId, description: 'The raw file bytes are the request body. File name, caption and an optional client thumbnail travel in headers.', requestBody: bin('Photo or video bytes'), responses: R({ 201: { description: 'Uploaded' }, 413: { description: 'File too large' }, 415: { description: 'Unsupported media type' }, 507: { description: 'Storage quota exceeded' } }) }),
    },
    '/api/v1/photos/storage': { get: op({ summary: 'Storage usage report', tag, admin: true }) },
    '/api/v1/photos/storage/limit': { put: op({ summary: 'Change the storage limit', tag, admin: true, stateChanging: true, requestBody: json(true), responses: R({ 409: { description: 'Limit locked by environment' } }) }) },
    '/api/v1/photos/{id}': {
      get: op({ summary: 'Photo details with comments and reactions', tag, params: id, responses: R() }),
      patch: op({ summary: 'Edit a photo caption or album', tag, stateChanging: true, params: id, requestBody: json(), responses: R() }),
      delete: op({ summary: 'Delete a photo', tag, stateChanging: true, params: id, responses: R() }),
    },
    '/api/v1/photos/{id}/thumbnail': { put: op({ summary: 'Replace the thumbnail of a photo', tag, stateChanging: true, params: id, requestBody: bin('Thumbnail image bytes'), responses: R() }) },
    '/api/v1/photos/{id}/file': { get: op({ summary: 'Photo or video file', tag, params: id, responses: R() }) },
    '/api/v1/photos/{id}/thumb': { get: op({ summary: 'Photo thumbnail', tag, params: id, responses: R() }) },
    '/api/v1/photos/{id}/download': { get: op({ summary: 'Download the original file', tag, params: id, responses: R() }) },
    '/api/v1/photos/{id}/favorite': { post: op({ summary: 'Toggle favourite', tag, stateChanging: true, params: id, responses: R() }) },
    '/api/v1/photos/{id}/reactions': { post: op({ summary: 'Toggle an emoji reaction', tag, stateChanging: true, params: id, requestBody: json(true), responses: R() }) },
    '/api/v1/photos/{id}/comments': {
      get: op({ summary: 'List comments of a photo', tag, params: id, responses: R() }),
      post: op({ summary: 'Comment on a photo', tag, stateChanging: true, params: id, requestBody: json(true), responses: R({ 201: { description: 'Comment added' } }) }),
    },
    '/api/v1/photos/{id}/comments/{commentId}': { delete: op({ summary: 'Delete a comment', tag, stateChanging: true, params: [...id, idParam('commentId', 'Comment ID')], responses: R() }) },
  });
}
