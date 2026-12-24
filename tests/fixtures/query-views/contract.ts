import {z} from 'zod';
import {defineContract,operation} from '@command-center/sdk/contracts';

export const contract=defineContract('QVIEW',{
  list:operation(z.strictObject({
    search:z.string(),scope:z.enum(['open','all']),includeClosed:z.boolean(),
    range:z.strictObject({days:z.number().nullable(),since:z.iso.datetime()}),
    page:z.number().int().nonnegative(),offset:z.number().int().nonnegative(),pageSize:z.number().int().positive(),
  }),z.strictObject({summary:z.string(),rows:z.array(z.string())})),
  independent:operation(z.strictObject({key:z.enum(['first','second'])}),z.strictObject({label:z.string()})),
  recover:operation(z.strictObject({}),z.strictObject({recovered:z.literal(true)}),true),
});
