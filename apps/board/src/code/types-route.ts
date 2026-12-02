import { API_TEXT } from './api-text.generated.ts';
import { DEFAULT_SOURCES } from './defaults-text.generated.ts';
import { CODE_API_VERSION } from './version.ts';

/** GET /code/types: the editor's types file and starting code, for the
    console on this Mac only. */
export function codeTypesResponse(req: Request, isLocal: boolean): Response {
  if (req.method !== 'GET')
    return new Response('method not allowed', { status: 405 });
  if (!isLocal) return Response.json({ error: 'local only' }, { status: 403 });
  return Response.json({
    version: CODE_API_VERSION,
    types: API_TEXT,
    defaults: DEFAULT_SOURCES,
  });
}
