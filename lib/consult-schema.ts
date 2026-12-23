import { z } from 'zod';

const text = z.string().min(1);
const ref = z.strictObject({ consultationId: text });
const row = z.strictObject({
  threadId: text,
  comment: text,
  verdict: text,
  reason: text,
  action: z.enum(['fix', 'reply', 'skip']),
  draft: text.optional(),
});
const exception = z.strictObject({ threadId: text, reason: text, evidence: text.optional() });
export const consultSchemas = {
  'consult:begin': z
    .strictObject({
      responseId: text,
      revision: text,
      rows: z.array(row),
      parent: text.optional(),
    })
    .or(ref),
  'consult:open': ref,
  'consult:reply': ref.extend({
    reply: z.union([
      z.strictObject({ agreeAll: z.literal(true) }),
      z.strictObject({ agreeRest: z.literal(true), exceptions: z.array(exception).min(1) }),
    ]),
  }),
};
