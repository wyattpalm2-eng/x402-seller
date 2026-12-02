declare const wx: {
  UA: string;
  observedMaxC(lat: number, lon: number, date: string): Promise<number | null>;
  metarNow(lat: number, lon: number): Promise<any>;
  [key: string]: any;
};
export = wx;
