declare const wx: {
  UA: string;
  observedMaxC(lat: number, lon: number, date: string): Promise<number | null>;
  [key: string]: any;
};
export = wx;
