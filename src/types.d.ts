declare module "sqlite-tag-spawned" {
  interface DatabaseTag {
    get(strings: TemplateStringsArray, ...values: unknown[]): Promise<any>;
    close(): void;
  }
  const sqlite: (filename: string) => DatabaseTag;
  export default sqlite;
}
