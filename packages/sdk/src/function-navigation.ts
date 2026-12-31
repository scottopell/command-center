import {z} from 'zod';

const nameSchema=z.string().regex(/^[A-Z][A-Z0-9]{0,31}$/);
// Match the native bridge's UTF-16 limit, including both halves of a surrogate pair.
const optionsSchema=z.strictObject({tail:z.string().refine(tail=>tail.length<=4096).optional()});

// The wire carries a public function name and the exact command tail, not a pack selector.
export function functionTarget(functionId:string,options:{tail?:string}={}) {
  return {functionId:nameSchema.parse(functionId),tail:optionsSchema.parse(options).tail??''};
}
