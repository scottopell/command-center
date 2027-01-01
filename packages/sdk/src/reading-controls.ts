import {createContext,useContext} from 'react';

// Shared by the host and bundled reader only; not an SDK package entrypoint.
export type ReadingController={
  open(request?:string):boolean;
  next(direction:-1|1):boolean;
  dismiss(restoreFocus?:boolean):boolean;
  cancelOpen(request:string):boolean;
  isOpen():boolean;
  hasFocus():boolean;
};
export type ReadingControls={
  bind(controller:ReadingController):()=>void;
  stateChanged():void;
  copyText(text:string,activation:MouseEvent):Promise<void>;
};
export const ReadingControlsContext=createContext<ReadingControls|null>(null);
export function useReadingControls():ReadingControls{
  const controls=useContext(ReadingControlsContext);
  if(!controls)throw new Error('Reading controls require an active entry');
  return controls;
}
