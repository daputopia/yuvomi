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

export function locationPaths() {
  const tag = 'Location';
  const id = [idParam('id')];
  const child = ' `child_restricted` (403) when a child account tries to manage places';
  return withCaseReasons('location', {
    '/api/v1/location/ingest': { post: '`invalid_token` (401) when the ingest token is missing or unknown; `module_disabled` (503) while the Location module is switched off' },
    '/api/v1/location/places': { post: child },
    '/api/v1/location/places/{id}': { put: child, delete: child },
  }, {
    '/api/v1/location/ingest': {
      post: op({
        summary: 'Report a location from OwnTracks or Home Assistant',
        tag,
        auth: false,
        description: 'Authenticated by a personal ingest token: HTTP Basic password, `Authorization: Bearer`, `?token=` or the `X-Location-Token` header. Payloads of OwnTracks HTTP mode (`_type: location`) and Home Assistant are accepted.',
        requestBody: json(true),
        responses: { 200: { description: 'Location recorded' }, 400: { $ref: '#/components/responses/BadRequest' }, 401: { $ref: '#/components/responses/Unauthorized' }, 503: { description: 'Location module disabled' }, 500: { $ref: '#/components/responses/InternalServerError' } },
      }),
    },
    '/api/v1/location/members': { get: op({ summary: 'Latest location of every member the caller may see', tag }) },
    '/api/v1/location/report': { post: op({ summary: 'Report the caller\'s own location from the browser', tag, stateChanging: true, requestBody: json(true), responses: R() }) },
    '/api/v1/location/sharing': {
      get: op({ summary: 'Read location sharing rules', tag }),
      put: op({ summary: 'Change location sharing rules', tag, stateChanging: true, requestBody: json(true), responses: R() }),
    },
    '/api/v1/location/places': {
      get: op({ summary: 'List places', tag }),
      post: op({ summary: 'Create a place', tag, stateChanging: true, requestBody: json(true), responses: R({ 201: { description: 'Place created' } }) }),
    },
    '/api/v1/location/places/{id}': {
      put: op({ summary: 'Update a place', tag, stateChanging: true, params: id, requestBody: json(true), responses: R() }),
      delete: op({ summary: 'Delete a place', tag, stateChanging: true, params: id, responses: R() }),
    },
    '/api/v1/location/history': { get: op({ summary: 'Location history of a member', tag, params: [q('user_id', 'Member id'), q('from', 'Start of the range'), q('to', 'End of the range')] }) },
    '/api/v1/location/events': { get: op({ summary: 'Place arrival and departure events', tag }) },
    '/api/v1/location/purge': { post: op({ summary: 'Delete old location history', tag, stateChanging: true, requestBody: json(), responses: R() }) },
    '/api/v1/location/tokens': {
      get: op({ summary: 'List ingest tokens', tag }),
      post: op({ summary: 'Create an ingest token', tag, stateChanging: true, requestBody: json(), responses: R({ 201: { description: 'Token created; shown once' } }) }),
    },
    '/api/v1/location/tokens/{id}': { delete: op({ summary: 'Revoke an ingest token', tag, stateChanging: true, params: id, responses: R() }) },
    '/api/v1/location/config': {
      get: op({ summary: 'Read location settings', tag }),
      put: op({ summary: 'Change location settings', tag, admin: true, stateChanging: true, requestBody: json(true), responses: R() }),
    },
  });
}
