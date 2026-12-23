import type {JsonValue} from '../../sdk/src/contracts.ts';

export type JsonObject={ [key:string]:JsonValue };

const maxDepth=8;
const maxLength=4096;
const unsupported=['$ref','$dynamicRef','$recursiveRef','allOf','anyOf','oneOf','not','if','then','else',
  'dependentSchemas','dependencies','patternProperties','prefixItems'];

function isObject(value:JsonValue|undefined):value is JsonObject {
  return value!==null&&typeof value==='object'&&!Array.isArray(value);
}

// Project authoring hints, not validation constraints. Unsupported nodes become unknown.
export function argumentType(schema:JsonObject):string {
  let output='';
  function write(text:string) {
    if(text.length>maxLength-output.length)return false;
    output+=text;
    return true;
  }
  function quote(text:string) {
    // Bound the input before escaping it; some characters expand to six code units.
    return text.length<=maxLength-output.length&&
      write(JSON.stringify(text).replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029'));
  }
  function render(value:JsonValue|undefined,depth:number):boolean {
    if(depth>=maxDepth||!isObject(value)||unsupported.some(key=>Object.hasOwn(value,key)))return write('unknown');
    const {type,enum:choices}=value;
    if(choices!==undefined){
      if(!Array.isArray(choices)||choices.length===0)return write('unknown');
      if(choices.length>maxLength-output.length)return false;
      const start=output;
      for(const [index,choice] of choices.entries()){
        const scalar=choice===null?'null':typeof choice;
        const literal=choice===null||typeof choice==='string'||typeof choice==='boolean'||
          (typeof choice==='number'&&Number.isFinite(choice));
        const compatible=type===undefined||type===scalar||(type==='integer'&&typeof choice==='number'&&Number.isInteger(choice));
        if(!literal||!compatible){
          output=start;
          return write('unknown');
        }
        if(index>0&&!write(' | '))return false;
        if(!(typeof choice==='string'?quote(choice):write(String(choice))))return false;
      }
      return true;
    }
    switch(type){
      case 'string':case 'number':case 'boolean':case 'null':return write(type);
      case 'integer':return write('number');
      case 'array':{
        const {items}=value;
        if(items!==undefined&&typeof items!=='boolean'&&!isObject(items))return write('unknown');
        return write('Array<')&&render(items,depth+1)&&write('>');
      }
      case 'object':{
        const {properties={},required=[]}=value;
        if(!isObject(properties)||!Array.isArray(required))return write('unknown');
        if(required.length>maxLength)return false;
        const pending=new Set<string>();
        for(const name of required){
          if(typeof name!=='string'||pending.has(name))return write('unknown');
          pending.add(name);
        }
        let hasFields=false;
        function field(name:string,optional:boolean,child:JsonValue|undefined) {
          if(!hasFields&&!write('{ '))return false;
          hasFields=true;
          return quote(name)&&write(optional?'?: ':': ')&&render(child,depth+1)&&write('; ');
        }
        for(const name in properties){
          if(!Object.hasOwn(properties,name))continue;
          const optional=!pending.delete(name);
          if(!field(name,optional,properties[name]))return false;
        }
        for(const name of pending){
          if(!field(name,false,undefined))return false;
        }
        return write(hasFields?'}':'Record<string, unknown>');
      }
      default:return write('unknown');
    }
  }
  // Never return a truncated expression if the whole projection exceeds the budget.
  return render(schema,0)?output:'unknown';
}
