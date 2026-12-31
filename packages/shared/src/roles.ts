/** 弱い順。上位は下位の権限をすべて含む(docs/design/security.md 3章) */
export const PROJECT_ROLES = ['viewer', 'executor', 'designer', 'admin'] as const
export type ProjectRole = (typeof PROJECT_ROLES)[number]

export const ROLE_NAMES: Record<ProjectRole, string> = {
  viewer: '閲覧者', executor: '実行者', designer: '設計者', admin: 'プロジェクト管理者',
}

export const hasRole = (actual: ProjectRole, required: ProjectRole): boolean =>
  PROJECT_ROLES.indexOf(actual) >= PROJECT_ROLES.indexOf(required)

export const strongestRole = (roles: readonly ProjectRole[]): ProjectRole | undefined =>
  PROJECT_ROLES.findLast((r) => roles.includes(r))
