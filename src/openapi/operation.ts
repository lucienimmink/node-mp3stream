import type { operations } from "../generated/openapi/schema.d.ts";

export type OperationId = keyof operations;

export type JsonRequestBody<Id extends OperationId> =
  operations[Id] extends { requestBody: { content: infer C } }
    ? C extends { "application/json": infer B }
      ? B
      : never
    : never;

export type JsonResponse<
  Id extends OperationId,
  Status extends number,
> = operations[Id] extends {
  responses: infer R;
}
  ? Status extends keyof R
    ? R[Status] extends { content: infer C }
      ? C extends { "application/json": infer B }
        ? B
        : never
      : never
    : never
  : never;

export type PathParameters<Id extends OperationId> =
  operations[Id] extends { parameters: { path: infer P } } ? P : never;

export type QueryParameters<Id extends OperationId> =
  operations[Id] extends { parameters: { query: infer P } } ? P : never;
