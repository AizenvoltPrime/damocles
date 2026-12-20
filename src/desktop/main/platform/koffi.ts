// Main's FFI to the Windows API. koffi is required lazily, behind each caller's win32 check, so no other platform loads it.

/** The part of koffi main binds through; each caller casts a bound function to its own signature. */
export interface KoffiModule {
  load: (library: string) => { func: (convention: string, name: string, result: string, parameters: string[]) => unknown };
}

/** koffi's callback types, for a function Windows calls later; a binding names its prototype as `<name> *`. */
export interface KoffiCallbacks {
  // a prototype's name is koffi's for the whole process, so a binding declares it once
  proto: (convention: string, name: string, result: string, parameters: string[]) => unknown;
  register: (callback: (...args: never[]) => void, type: string) => unknown;
}

export function koffi(): KoffiModule & KoffiCallbacks {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('koffi') as KoffiModule & KoffiCallbacks;
}
