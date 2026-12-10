declare const projectIdBrand: unique symbol;

export type ProjectId = string & {
  readonly [projectIdBrand]: "ProjectId";
};

export function projectId(value: string): ProjectId {
  if (value.trim().length === 0) {
    throw new Error("project_id.empty");
  }

  return value as ProjectId;
}
