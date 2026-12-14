declare module "prompts" {
  interface PromptObject {
    type: "text" | "password" | "confirm";
    name: string;
    message: string;
    initial?: boolean | string;
    validate?: (value: string) => boolean | string;
  }
  interface Options {
    onCancel?: () => void;
  }
  function prompts(questions: PromptObject | PromptObject[], options?: Options): Promise<Record<string, unknown>>;
  export default prompts;
}
