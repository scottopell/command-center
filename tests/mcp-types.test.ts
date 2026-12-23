import assert from 'node:assert/strict';
import {test} from 'node:test';
import {argumentType} from '../packages/backend/src/mcp-types.ts';
import type {JsonValue} from '../packages/sdk/src/contracts.ts';

type JsonObject={ [key:string]:JsonValue };

test('projects required and optional arguments, primitives, and nested arrays',()=>{
  assert.equal(argumentType({
    type:'object',
    properties:{
      sku:{type:'string'},
      limit:{type:'integer'},
      ratio:{type:'number'},
      groups:{type:'array',items:{type:'object',properties:{active:{type:'boolean'},empty:{type:'null'}},required:['active']}},
    },
    required:['sku','groups','opaque'],
  }),'{ "sku": string; "limit"?: number; "ratio"?: number; "groups": Array<{ "active": boolean; "empty"?: null; }>; "opaque": unknown; }');
  assert.equal(argumentType({type:'array'}),'Array<unknown>');
  assert.equal(argumentType({type:'object'}),'Record<string, unknown>');
});

test('renders scalar enums as literals, including as array items',()=>{
  assert.equal(argumentType({type:'array',items:{enum:['ready',-1.5,true,false,null]}}),
    'Array<"ready" | -1.5 | true | false | null>');
  assert.equal(argumentType({type:'integer',enum:[0,2]}),'0 | 2');
});

test('quotes property names and enum strings as TypeScript string literals',()=>{
  const name='x"; injected: any; //';
  const choice='a"\\\n\u2028\u2029}; type Injected = any;';
  assert.equal(argumentType({type:'object',properties:{[name]:{enum:[choice]}},required:[name]}),
    String.raw`{ "x\"; injected: any; //": "a\"\\\n\u2028\u2029}; type Injected = any;"; }`);
});

test('uses unknown for unsupported and malformed schemas',()=>{
  const unsupported:JsonObject[]=[
    {}, {type:['string','null']}, {type:'string',allOf:[]}, {anyOf:[{type:'string'}]},
    {oneOf:[{type:'object'}]}, {type:'number',not:{enum:[0]}}, {$ref:'#/$defs/name'},
    {type:'object',properties:[]}, {type:'object',required:['name',1]},
    {type:'array',items:[{type:'string'}]}, {type:'array',prefixItems:[{type:'string'}]},
    {enum:[]}, {enum:['ok',{}]}, {enum:'invalid'}, {enum:[Infinity]},
  ];
  for(const schema of unsupported)assert.equal(argumentType(schema),'unknown');
  assert.equal(argumentType({type:'object',properties:{known:{type:'boolean'},opaque:{oneOf:[]},malformed:null}}),
    '{ "known"?: boolean; "opaque"?: unknown; "malformed"?: unknown; }');
});

test('bounds recursion and returns unknown rather than truncating oversized output',()=>{
  let deep:JsonObject={type:'string'};
  for(let i=0;i<1000;i++)deep={type:'array',items:deep};
  const deepType=argumentType(deep);
  assert.match(deepType,/^(?:Array<)+unknown>+$/);
  assert.ok(deepType.length<256);

  let wide:JsonObject={type:'string'};
  for(let i=0;i<7;i++)wide={type:'object',properties:{a:wide,b:wide,c:wide,d:wide}};
  assert.equal(argumentType(wide),'unknown');
  assert.equal(argumentType({type:'object',properties:{['x'.repeat(10000)]:{type:'string'}}}),'unknown');
  assert.equal(argumentType({enum:['\0'.repeat(1000)]}),'unknown');
});
