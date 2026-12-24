// REQ-QL-011/013: one draft/application policy; owner filtering stays in the worker.
export const TEXT_FILTER_DELAY_MS=200;
export interface ChoiceOption<T extends string=string>{value:T;label:string}
export interface DateRangeValue{days:number|null;since:string}
type FilterKind='text'|'choice'|'toggle'|'dateRange';
export interface FilterField<T=unknown,K extends FilterKind=FilterKind>{
  readonly kind:K;readonly label:string;readonly default:T|(()=>T);
  readonly options?:readonly ChoiceOption[];readonly maxLength?:number;readonly placeholder?:string;readonly initialFocus?:boolean;
  readonly days?:readonly number[];
}
export type FilterFields=Record<string,FilterField<any>>;
export type FilterValues<F extends FilterFields>={[K in keyof F]:F[K] extends FilterField<infer T>?T:never};
export type FilterChange<F extends FilterFields>={[K in keyof F]:{key:K;value:FilterValues<F>[K]}}[keyof F];
export function text(options:{label:string;default?:string;maxLength?:number;placeholder?:string;initialFocus?:boolean}):FilterField<string,'text'>{
  if(options.maxLength!==undefined&&(!Number.isSafeInteger(options.maxLength)||options.maxLength<0))throw new Error('Invalid text filter length');
  return Object.freeze({kind:'text',...options,default:options.default??''});
}
export function choice<const T extends string>(options:{label:string;default:T;options:readonly ChoiceOption<T>[];initialFocus?:boolean}):FilterField<T,'choice'>{
  return Object.freeze({kind:'choice',...options,options:Object.freeze(options.options.map(option=>Object.freeze({...option})))});
}
export function toggle(options:{label:string;default:boolean}):FilterField<boolean,'toggle'>{return Object.freeze({kind:'toggle',...options});}
export function dateRange({label,defaultDays,days=[1,7,30]}:{label:string;defaultDays:number;days?:readonly number[]}):FilterField<DateRangeValue,'dateRange'>{
  if(!days.includes(defaultDays)||days.some(day=>!Number.isFinite(day)||day<=0))throw new Error('Invalid date-range presets');
  return Object.freeze({kind:'dateRange',label,days:Object.freeze([...days]),default:()=>relativeRange(defaultDays)});
}
export function relativeRange(days:number):DateRangeValue{return {days,since:new Date(Date.now()-days*86400000).toISOString()};}
export function localDate(iso:string){const date=new Date(iso);return `${String(date.getFullYear()).padStart(4,'0')}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;}
export function customRange(value:string):DateRangeValue|null{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value)||value.startsWith('0000-'))return null;
  const date=new Date(value+'T00:00:00');return Number.isFinite(date.getTime())&&localDate(date.toISOString())===value?{days:null,since:date.toISOString()}:null;
}
function equal(a:unknown,b:unknown){return a===b||JSON.stringify(a)===JSON.stringify(b);}
export interface FilterSnapshot<F extends FilterFields>{
  readonly draft:FilterValues<F>;readonly applied:FilterValues<F>;readonly page:number;readonly isDebouncing:boolean;readonly isDirty:boolean;
  readonly invalidDates:ReadonlyMap<keyof F,string>;
}
export class FilterController<F extends FilterFields>{
  private state:FilterSnapshot<F>;
  private baseline:FilterValues<F>;
  private completeDraft:FilterValues<F>;
  private timer:ReturnType<typeof setTimeout>|undefined;
  private active=false;
  private composing=new Map<keyof F,string>();
  // Keep incomplete date input separate from the typed values passed to reducers and mappers.
  private invalidDates:ReadonlyMap<keyof F,string>=new Map();
  private listeners=new Set<()=>void>();
  readonly fields:F;
  private readonly reduce:((filters:FilterValues<F>,change:FilterChange<F>)=>FilterValues<F>)|undefined;
  constructor(fields:F,reduce?: (filters:FilterValues<F>,change:FilterChange<F>)=>FilterValues<F>,initial?:Partial<FilterValues<F>>){
    this.fields=fields;this.reduce=reduce;
    this.baseline=this.defaults();
    this.completeDraft=this.validate({...this.baseline,...initial});
    this.state=this.snapshot(this.completeDraft,this.completeDraft,0);
  }
  private defaults(){return this.validate(Object.fromEntries(Object.entries(this.fields).map(([key,field])=>[key,typeof field.default==='function'?field.default():field.default])) as FilterValues<F>);}
  private validate(values:FilterValues<F>):FilterValues<F>{
    if(Object.keys(values).some(key=>!Object.hasOwn(this.fields,key)))throw new Error('Unknown filter');
    // Build in field order so a reducer can return the same values in a different order.
    return Object.freeze(Object.fromEntries(Object.entries(this.fields).map(([key,field])=>{
      const value:unknown=values[key];
      if(field.kind==='dateRange'){
        if(!value||typeof value!=='object'||!('since' in value)||typeof value.since!=='string'||!Number.isFinite(Date.parse(value.since))||!('days' in value)||(value.days!==null&&(typeof value.days!=='number'||!field.days?.includes(value.days))))throw new Error('Invalid filter: '+key);
        return [key,Object.freeze({days:value.days,since:value.since})];
      }
      if(field.kind==='toggle'?typeof value!=='boolean':typeof value!=='string'||(field.maxLength!==undefined&&value.length>field.maxLength))throw new Error('Invalid filter: '+key);
      return [key,value];
    }))) as FilterValues<F>;
  }
  private snapshot(draft:FilterValues<F>,applied:FilterValues<F>,page:number):FilterSnapshot<F>{
    const isDirty=Object.entries(this.fields).some(([key,field])=>{
      const value=draft[key],baseline=this.baseline[key];
      if(field.kind==='dateRange'&&(value as DateRangeValue).days!==null)return (value as DateRangeValue).days!==(baseline as DateRangeValue).days;
      return !equal(value,baseline);
    });
    const invalidDates=this.invalidDates,hasInvalidDate=invalidDates.size>0;
    return Object.freeze({draft,applied,page,invalidDates,isDebouncing:!hasInvalidDate&&(this.composing.size>0||!equal(draft,applied)),isDirty:isDirty||hasInvalidDate});
  }
  getSnapshot=()=>this.state;
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};};
  private publish(applied:FilterValues<F>,page:number){
    const draft=this.composing.size?Object.freeze({...this.completeDraft,...Object.fromEntries(this.composing)}) as FilterValues<F>:this.completeDraft;
    const next=this.snapshot(equal(this.state.draft,draft)?this.state.draft:draft,equal(this.state.applied,applied)?this.state.applied:applied,page);
    if(next.draft===this.state.draft&&next.applied===this.state.applied&&next.page===this.state.page&&next.isDebouncing===this.state.isDebouncing&&next.isDirty===this.state.isDirty&&next.invalidDates===this.state.invalidDates)return;
    this.state=next;for(const listener of this.listeners)listener();
  }
  private clear(){if(this.timer!==undefined)clearTimeout(this.timer);this.timer=undefined;}
  private schedule(){this.clear();if(this.active&&!this.composing.size&&this.state.isDebouncing)this.timer=setTimeout(()=>this.flush(),TEXT_FILTER_DELAY_MS);}
  resume=()=>{this.active=true;this.schedule();};
  suspend=()=>{this.active=false;this.clear();};
  isComposing=(key:keyof F)=>this.composing.has(key);
  // A blur or covered view can lose compositionend. Keep the last complete draft,
  // but never send the unfinished text or run the owner's reducer on it.
  cancelComposition=(key?:keyof F)=>{
    if(key===undefined){if(!this.composing.size)return;this.composing.clear();}
    else if(!this.composing.delete(key))return;
    this.publish(this.state.applied,this.state.page);this.schedule();
  };
  setDateDraft=(key:keyof F,draft:string)=>{
    if(!Object.hasOwn(this.fields,key)||this.fields[key].kind!=='dateRange')throw new Error('Not a date filter: '+String(key));
    const range=customRange(draft);
    if(range){this.set(key,range as FilterValues<F>[keyof F]);return;}
    if(this.invalidDates.get(key)===draft)return;
    this.clear();
    this.invalidDates=new Map(this.invalidDates).set(key,draft);
    this.publish(this.state.applied,this.state.page);
  };
  set=<K extends keyof F>(key:K,value:FilterValues<F>[K],composing=false)=>{
    if(!Object.hasOwn(this.fields,key))throw new Error('Unknown filter');
    const isText=this.fields[key].kind==='text';
    const candidate=this.validate({...this.completeDraft,[key]:value});
    if(isText&&composing){
      this.clear();this.composing.set(key,candidate[key] as string);this.publish(this.state.applied,this.state.page);return;
    }
    if(!equal(this.completeDraft,candidate)){
      const change={key,value:candidate[key]} as FilterChange<F>;
      this.completeDraft=this.reduce?this.validate(this.reduce(candidate,change)):candidate;
    }
    this.clear();this.composing.delete(key);
    if(this.invalidDates.has(key)){
      const invalidDates=new Map(this.invalidDates);invalidDates.delete(key);this.invalidDates=invalidDates;
    }
    if(isText||this.composing.size||this.invalidDates.size){this.publish(this.state.applied,this.state.page);this.schedule();}
    else this.publish(this.completeDraft,0);
  };
  flush=()=>{this.clear();if(!this.composing.size&&this.state.isDebouncing)this.publish(this.completeDraft,0);};
  reset=()=>{
    const defaults=this.defaults();this.clear();this.composing.clear();if(this.invalidDates.size)this.invalidDates=new Map();
    this.completeDraft=this.baseline=defaults;this.publish(defaults,0);
  };
  setPage=(page:number)=>{if(!Number.isSafeInteger(page)||page<0)throw new Error('Invalid page');if(this.composing.size||this.invalidDates.size)return;this.clear();this.publish(this.completeDraft,this.state.isDebouncing?0:page);};
}
