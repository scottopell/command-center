import assert from 'node:assert/strict';
import {test} from 'node:test';
import {functionTarget} from '../packages/sdk/src/function-navigation.ts';

test('function navigation addresses one public name and preserves the exact command tail',()=>{
  const tail='  ID Case/Sensitive\n例 🚀  ';
  assert.deepEqual(functionTarget('EXAMPLE',{tail}),{functionId:'EXAMPLE',tail});
  assert.deepEqual(functionTarget('EXAMPLE'),{functionId:'EXAMPLE',tail:''});
  assert.deepEqual(functionTarget('EXAMPLE',{tail:''}),{functionId:'EXAMPLE',tail:''});
  assert.deepEqual(functionTarget('EXAMPLE',{tail:'   '}),{functionId:'EXAMPLE',tail:'   '});
  const maxName='A'+'1'.repeat(31),maxTail='🚀'.repeat(2048);
  assert.deepEqual(functionTarget(maxName,{tail:maxTail}),{functionId:maxName,tail:maxTail});
});

test('function navigation rejects malformed names, oversized tails, and extra target options',()=>{
  for(const name of ['', 'example', '../EXAMPLE', 'EXAMPLE OTHER', 'EXAMPLE\n', '9EXAMPLE', 'A'.repeat(33)]){
    assert.throws(()=>functionTarget(name),`invalid function name: ${JSON.stringify(name)}`);
  }
  for(const options of [{tail:'x'.repeat(4097)},{tail:'🚀'.repeat(2049)},{tail:42},{tail:null},null,{tail:'ok',packId:'example'},{sequence:[]}]){
    assert.throws(()=>functionTarget('EXAMPLE',options as {tail?:string}));
  }
});
