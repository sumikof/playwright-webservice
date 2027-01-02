# DBテーブル定義（自動生成）

`npm run db:doc` で `apps/server/src/db/schema` から生成する。**直接編集しない。** 設計意図は [database.md](database.md) を参照。

## 利用者・権限

```mermaid
erDiagram
  app_user |o--o{ user_identity : linked_by
  app_user ||--o{ api_token : user_id
  app_user ||--o{ local_credential : user_id
  app_user ||--o{ project_member : user_id
  app_user ||--o{ user_identity : user_id
  app_user ||--o{ user_session : user_id
  project ||--o{ api_token : project_id
  project ||--o{ group_mapping : project_id
  project ||--o{ project_member : project_id
  user_identity |o--o{ user_session : identity_id
```

### api_token

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| user_id | uuid | ○ | → app_user |
| name | text | ○ |  |
| token_prefix | text | ○ |  |
| token_hash | text | ○ | UNIQUE |
| scope | token_scope（notify / api） | ○ |  |
| role | project_role（admin / designer / executor / viewer） | ○ |  |
| expires_at | timestamp with time zone | ○ |  |
| revoked_at | timestamp with time zone |  |  |
| last_used_at | timestamp with time zone |  |  |
| created_at | timestamp with time zone | ○ |  |

検査制約: `api_token_expiry`

### app_user

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| display_name | text | ○ |  |
| email | text |  |  |
| is_system_admin | boolean | ○ |  |
| disabled_at | timestamp with time zone |  |  |
| created_at | timestamp with time zone | ○ |  |
| version | integer | ○ |  |

### group_mapping

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| issuer | text | ○ |  |
| external_group | text | ○ |  |
| role | project_role（admin / designer / executor / viewer） | ○ |  |

一意: `project_id, issuer, external_group`

### local_credential

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| user_id | uuid | ○ | PK → app_user |
| login_name | text | ○ | UNIQUE |
| password_hash | text | ○ |  |
| must_change | boolean | ○ |  |
| failed_count | integer | ○ |  |
| locked_until | timestamp with time zone |  |  |
| changed_at | timestamp with time zone | ○ |  |

### login_throttle

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| key | text | ○ | PK |
| failed_count | integer | ○ |  |
| locked_until | timestamp with time zone |  |  |
| updated_at | timestamp with time zone | ○ |  |

### pending_identity

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| provider | identity_provider（local / ldap / oidc） | ○ |  |
| issuer | text | ○ |  |
| subject | text | ○ |  |
| name | text |  |  |
| display_name | text | ○ |  |
| email | text |  |  |
| groups | text[] | ○ |  |
| created_at | timestamp with time zone | ○ |  |
| last_seen_at | timestamp with time zone | ○ |  |

一意: `issuer, subject`

### project

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| code | text | ○ | UNIQUE |
| name | text | ○ |  |
| archived_at | timestamp with time zone |  |  |
| evidence_days | integer |  |  |
| created_at | timestamp with time zone | ○ |  |
| version | integer | ○ |  |

検査制約: `project_evidence_days`

### project_member

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| project_id | uuid | ○ | PK → project |
| user_id | uuid | ○ | PK → app_user |
| role | project_role（admin / designer / executor / viewer） | ○ |  |
| via_group | boolean | ○ | PK |
| created_at | timestamp with time zone | ○ |  |

### user_identity

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| user_id | uuid | ○ | → app_user |
| provider | identity_provider（local / ldap / oidc） | ○ |  |
| issuer | text | ○ |  |
| subject | text | ○ |  |
| name | text |  |  |
| groups | text[] | ○ |  |
| linked_by | uuid |  | → app_user |
| last_login_at | timestamp with time zone |  |  |
| created_at | timestamp with time zone | ○ |  |

一意: `issuer, subject`

### user_session

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| token_hash | text | ○ | PK |
| user_id | uuid | ○ | → app_user |
| identity_id | uuid |  | → user_identity |
| csrf_token | text | ○ |  |
| created_at | timestamp with time zone | ○ |  |
| last_seen_at | timestamp with time zone | ○ |  |
| expires_at | timestamp with time zone | ○ |  |

## 環境・操作目録

```mermaid
erDiagram
  app_user |o--o{ environment_observation : recorded_by
  app_user |o--o{ secret : updated_by
  business_calendar |o--o{ environment : calendar_id
  business_calendar ||--o{ calendar_exception : calendar_id
  environment ||--o{ environment_observation : environment_id
  environment ||--o{ environment_state_source : environment_id
  environment ||--o{ environment_value : environment_id
  environment ||--o{ system_endpoint : environment_id
  environment_state_source ||--o{ environment_state_check : source_id
  operation |o--o{ environment_state_source : operation_id
  operation ||--o{ endpoint_operation : operation_id
  operation ||--o{ operation_contract : operation_id
  operation_contract ||--o{ endpoint_operation : operation_id_contract_id
  project ||--o{ business_calendar : project_id
  project ||--o{ environment : project_id
  project ||--o{ secret : project_id
  project ||--o{ target_system : project_id
  secret |o--o{ environment_value : secret_id
  secret |o--o{ system_endpoint : auth_secret_id
  system_endpoint ||--o{ endpoint_operation : endpoint_id
  system_endpoint ||--o{ environment_state_check : endpoint_id
  target_system |o--o{ environment_observation : system_id
  target_system ||--o{ operation : system_id
  target_system ||--o{ system_endpoint : system_id
```

### business_calendar

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| name | text | ○ |  |
| closed_weekdays | integer[] | ○ |  |
| version | integer | ○ |  |

一意: `project_id, name`、`project_id, id`

### calendar_exception

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| calendar_id | uuid | ○ | PK → business_calendar |
| day | date | ○ | PK |
| is_business_day | boolean | ○ |  |
| note | text |  |  |

### endpoint_operation

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| project_id | uuid | ○ |  |
| endpoint_id | uuid | ○ | PK → system_endpoint |
| operation_id | uuid | ○ | PK → operation → operation_contract |
| contract_id | uuid | ○ | → operation_contract |
| last_synced_at | timestamp with time zone | ○ |  |
| missing_since | timestamp with time zone |  |  |

### environment

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| name | text | ○ |  |
| calendar_id | uuid |  | → business_calendar |
| archived_at | timestamp with time zone |  |  |
| version | integer | ○ |  |

一意: `project_id, name`、`project_id, id`

### environment_observation

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| environment_id | uuid | ○ | → environment |
| system_id | uuid |  | → target_system |
| kind | state_kind（business_date / batch / health / build） | ○ |  |
| key | text | ○ |  |
| value | jsonb |  |  |
| error | text |  |  |
| source | state_source（api / query / screen / manual / notification） | ○ |  |
| observed_at | timestamp with time zone | ○ |  |
| recorded_by | uuid |  | → app_user |

### environment_state_check

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| source_id | uuid | ○ | → environment_state_source |
| date | text | ○ |  |
| endpoint_id | uuid | ○ | → system_endpoint |
| api_base_url | text | ○ |  |
| auth_secret_id | uuid |  |  |
| started_at | timestamp with time zone | ○ |  |
| submitted_at | timestamp with time zone |  |  |
| run_id | text |  |  |
| turn | boolean | ○ |  |
| touched_at | timestamp with time zone | ○ |  |

一意: `source_id, date`

### environment_state_source

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| environment_id | uuid | ○ | → environment |
| kind | state_kind（business_date / batch / health / build） | ○ |  |
| key | text | ○ |  |
| operation_id | uuid |  | → operation |
| inputs | jsonb | ○ |  |
| value_path | text | ○ |  |
| success_value | text | ○ |  |
| configured_at | timestamp with time zone |  |  |
| version | integer | ○ |  |

一意: `environment_id, kind, key`

### environment_value

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| project_id | uuid | ○ |  |
| environment_id | uuid | ○ | PK → environment |
| key | text | ○ | PK |
| value | jsonb |  |  |
| secret_id | uuid |  | → secret |
| version | integer | ○ |  |

検査制約: `environment_value_one_of`

### operation

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| system_id | uuid | ○ | → target_system |
| kind | operation_kind（scenario / query） | ○ |  |
| external_id | text | ○ |  |
| summary | text | ○ |  |
| category | text |  |  |
| tags | text[] | ○ |  |
| side_effect | side_effect（read / write / unclassified） | ○ |  |
| enabled | boolean | ○ |  |
| version | integer | ○ |  |

一意: `system_id, kind, external_id`、`project_id, id`

### operation_contract

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| operation_id | uuid | ○ | → operation |
| content_hash | text | ○ |  |
| input_schema | json | ○ |  |
| output_schema | json | ○ |  |
| first_seen_at | timestamp with time zone | ○ |  |

一意: `operation_id, content_hash`、`operation_id, id`

### secret

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| name | text | ○ |  |
| ciphertext | text | ○ |  |
| key_id | text | ○ |  |
| updated_by | uuid |  | → app_user |
| updated_at | timestamp with time zone | ○ |  |
| version | integer | ○ |  |

一意: `project_id, name`、`project_id, id`

### system_endpoint

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| environment_id | uuid | ○ | → environment |
| system_id | uuid | ○ | → target_system |
| api_base_url | text | ○ |  |
| auth_secret_id | uuid |  | → secret |
| max_concurrency | integer | ○ |  |
| allow_sensitive | boolean | ○ |  |
| enabled | boolean | ○ |  |
| capabilities | text[] | ○ |  |
| state_checked_at | timestamp with time zone |  |  |
| health_ok | boolean |  |  |
| health_message | text |  |  |
| health_checked_at | timestamp with time zone |  |  |
| version | integer | ○ |  |

一意: `environment_id, system_id`、`project_id, id`

検査制約: `system_endpoint_concurrency`

### target_system

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| code | text | ○ |  |
| name | text | ○ |  |
| archived_at | timestamp with time zone |  |  |
| version | integer | ○ |  |

一意: `project_id, code`、`project_id, id`

## テスト資産・計画

```mermaid
erDiagram
  app_user |o--o{ asset_change : actor_id
  app_user |o--o{ asset_revision : created_by
  app_user |o--o{ case_generation : created_by
  app_user |o--o{ plan_item : assignee_id
  app_user |o--o{ test_case : assignee_id
  app_user |o--o{ test_case : updated_by
  asset_revision |o--o{ plan_item : case_revision_id
  asset_revision |o--o{ plan_item : spec_revision_id
  asset_revision ||--o{ plan_asset : revision_id
  case_generation |o--o{ test_case : generation_id
  environment |o--o{ shared_data_row : environment_id
  environment ||--o{ test_plan : environment_id
  folder |o--o{ folder : parent_id
  folder |o--o{ test_spec : folder_id
  operation |o--o{ test_step : operation_id
  project ||--o{ asset_change : project_id
  project ||--o{ asset_revision : project_id
  project ||--o{ folder : project_id
  project ||--o{ requirement : project_id
  project ||--o{ shared_data_set : project_id
  project ||--o{ test_condition : project_id
  project ||--o{ test_plan : project_id
  project ||--o{ test_spec : project_id
  project ||--o{ test_suite : project_id
  requirement |o--o{ requirement : parent_id
  requirement |o--o{ test_condition : requirement_id
  shared_data_set ||--o{ shared_data_row : set_id
  test_case |o--o{ suite_item : case_id
  test_case ||--o{ coverage_link : case_id
  test_case ||--o{ plan_item : case_id
  test_condition ||--o{ coverage_link : condition_id
  test_plan ||--o{ plan_asset : plan_id
  test_plan ||--o{ plan_item : plan_id
  test_spec |o--o{ test_condition : project_id_spec_id
  test_spec |o--o{ test_step : procedure_id
  test_spec ||--o{ case_generation : project_id_spec_id
  test_spec ||--o{ spec_column : spec_id
  test_spec ||--o{ suite_item : project_id_spec_id
  test_spec ||--o{ test_case : project_id_spec_id
  test_spec ||--o{ test_step : project_id_spec_id
  test_step ||--o{ assertion : step_id
  test_step ||--o{ step_dependency : from_step_id
  test_step ||--o{ step_dependency : to_step_id
  test_suite ||--o{ suite_item : suite_id
```

### assertion

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| spec_id | uuid | ○ | → test_step |
| step_id | uuid | ○ | → test_step |
| name | text | ○ |  |
| rule | jsonb | ○ |  |
| enabled | boolean | ○ |  |
| position | double precision | ○ |  |

### asset_change

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| asset_type | asset_type（spec / case / shared_data / environment / suite / plan / requirement / condition） | ○ |  |
| asset_id | uuid | ○ |  |
| to_version | integer | ○ |  |
| diff | jsonb | ○ |  |
| actor_id | uuid |  | → app_user |
| at | timestamp with time zone | ○ |  |

一意: `asset_type, asset_id, to_version`

### asset_revision

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| asset_type | asset_type（spec / case / shared_data / environment / suite / plan / requirement / condition） | ○ |  |
| asset_id | uuid | ○ |  |
| revision | integer | ○ |  |
| content_hash | text | ○ |  |
| content | jsonb | ○ |  |
| label | text |  |  |
| created_by | uuid |  | → app_user |
| created_at | timestamp with time zone | ○ |  |

一意: `asset_type, asset_id, revision`、`asset_type, asset_id, content_hash`、`project_id, id`

### case_generation

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| spec_id | uuid | ○ | → test_spec |
| method | generation_method（boundary / equivalence / decision_table / all_combinations / pairwise / state_transition） | ○ |  |
| algorithm_version | integer | ○ |  |
| seed | integer | ○ |  |
| definition | jsonb | ○ |  |
| excluded | jsonb | ○ |  |
| created_by | uuid |  | → app_user |
| created_at | timestamp with time zone | ○ |  |

一意: `project_id, id`

### coverage_link

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| project_id | uuid | ○ |  |
| condition_id | uuid | ○ | PK → test_condition |
| case_id | uuid | ○ | PK → test_case |

### folder

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| parent_id | uuid |  | → folder |
| kind | spec_kind（integration / scenario / procedure） | ○ |  |
| name | text | ○ |  |
| position | double precision | ○ |  |
| version | integer | ○ |  |

一意: `project_id, id`、`project_id, kind, parent_id, name`

### plan_asset

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| project_id | uuid | ○ |  |
| plan_id | uuid | ○ | PK → test_plan |
| revision_id | uuid | ○ | PK → asset_revision |
| superseded_at | timestamp with time zone |  |  |

### plan_item

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| plan_id | uuid | ○ | → test_plan |
| case_id | uuid | ○ | → test_case |
| spec_revision_id | uuid |  | → asset_revision |
| case_revision_id | uuid |  | → asset_revision |
| assignee_id | uuid |  | → app_user |
| planned_on | date |  |  |
| removed_at | timestamp with time zone |  |  |
| version | integer | ○ |  |

一意: `plan_id, case_id`、`project_id, id`

検査制約: `plan_item_frozen_together`

### requirement

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| parent_id | uuid |  | → requirement |
| code | text | ○ |  |
| title | text | ○ |  |
| body | text | ○ |  |
| excluded_reason | text |  |  |
| version | integer | ○ |  |

一意: `project_id, code`、`project_id, id`

### shared_data_row

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| set_id | uuid | ○ | → shared_data_set |
| key | text | ○ |  |
| environment_id | uuid |  | → environment |
| values | jsonb | ○ |  |
| version | integer | ○ |  |

一意: `set_id, key, environment_id`

### shared_data_set

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| code | text | ○ |  |
| name | text | ○ |  |
| columns | jsonb | ○ |  |
| archived_at | timestamp with time zone |  |  |
| version | integer | ○ |  |

一意: `project_id, code`、`project_id, id`

### spec_column

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| spec_id | uuid | ○ | PK → test_spec |
| key | text | ○ | PK |
| title | text | ○ |  |
| role | column_role（input / expected / attribute） | ○ |  |
| type | column_type（text / number / boolean / date / select） | ○ |  |
| required | boolean | ○ |  |
| sensitive | boolean | ○ |  |
| constraints | jsonb | ○ |  |
| position | double precision | ○ |  |

### step_dependency

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| spec_id | uuid | ○ | → test_step → test_step |
| from_step_id | uuid | ○ | PK → test_step |
| to_step_id | uuid | ○ | PK → test_step |
| branch | text | ○ |  |

検査制約: `step_dependency_not_self`

### suite_item

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| suite_id | uuid | ○ | → test_suite |
| spec_id | uuid | ○ | → test_spec |
| case_id | uuid |  | → test_case |
| position | double precision | ○ |  |

一意: `suite_id, spec_id, case_id`

### test_case

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| spec_id | uuid | ○ | → test_spec |
| code | text | ○ |  |
| name | text | ○ |  |
| values | jsonb | ○ |  |
| tags | text[] | ○ |  |
| note | text | ○ |  |
| assignee_id | uuid |  | → app_user |
| content_hash | text | ○ |  |
| position | double precision | ○ |  |
| generation_id | uuid |  | → case_generation |
| deleted_at | timestamp with time zone |  |  |
| updated_at | timestamp with time zone | ○ |  |
| updated_by | uuid |  | → app_user |
| version | integer | ○ |  |

一意: `project_id, id`、`spec_id, code（条件付き）`

### test_condition

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| requirement_id | uuid |  | → requirement |
| spec_id | uuid |  | → test_spec |
| code | text | ○ |  |
| title | text | ○ |  |
| technique | text |  |  |
| excluded_reason | text |  |  |
| version | integer | ○ |  |

一意: `project_id, code`、`project_id, id`

### test_plan

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| code | text | ○ |  |
| name | text | ○ |  |
| environment_id | uuid | ○ | → environment |
| target_build | text |  |  |
| max_concurrency | integer |  |  |
| status | plan_status（draft / active / closed） | ○ |  |
| starts_on | date |  |  |
| ends_on | date |  |  |
| version | integer | ○ |  |

一意: `project_id, code`、`project_id, id`

検査制約: `test_plan_concurrency`、`test_plan_period`

### test_spec

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| folder_id | uuid |  | → folder |
| kind | spec_kind（integration / scenario / procedure） | ○ |  |
| code | text | ○ |  |
| name | text | ○ |  |
| description | text | ○ |  |
| tags | text[] | ○ |  |
| content_hash | text | ○ |  |
| archived_at | timestamp with time zone |  |  |
| created_at | timestamp with time zone | ○ |  |
| updated_at | timestamp with time zone | ○ |  |
| version | integer | ○ |  |

一意: `project_id, code`、`project_id, id`

### test_step

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| spec_id | uuid | ○ | → test_spec |
| key | text | ○ |  |
| name | text | ○ |  |
| kind | step_kind（operation / verify / set_variable / wait / manual / procedure / branch） | ○ |  |
| operation_id | uuid |  | → operation |
| procedure_id | uuid |  | → test_spec |
| day_offset | integer | ○ |  |
| config | jsonb | ○ |  |
| position | double precision | ○ |  |

一意: `spec_id, key`、`spec_id, id`

検査制約: `test_step_target`、`test_step_not_self`

### test_suite

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| code | text | ○ |  |
| name | text | ○ |  |
| archived_at | timestamp with time zone |  |  |
| version | integer | ○ |  |

一意: `project_id, code`、`project_id, id`

## 実行・結果

```mermaid
erDiagram
  app_user |o--o{ step_submission : reconciled_by
  app_user |o--o{ wait_condition : satisfied_by
  app_user ||--o{ execution_attempt : requested_by
  app_user ||--o{ failure_note : author_id
  app_user ||--o{ manual_review : reviewer_id
  app_user ||--o{ run_batch : requested_by
  asset_revision ||--o{ attempt_asset : revision_id
  asset_revision ||--o{ execution_attempt : case_revision_id
  asset_revision ||--o{ execution_attempt : spec_revision_id
  environment ||--o{ execution : environment_id
  environment ||--o{ external_signal : environment_id
  environment ||--o{ run_batch : environment_id
  execution ||--o{ execution_attempt : execution_id
  execution_attempt ||--o{ attempt_asset : attempt_id
  execution_attempt ||--o{ failure_note : attempt_id
  execution_attempt ||--o{ manual_review : attempt_id
  execution_attempt ||--o{ run_variable : attempt_id
  execution_attempt ||--o{ step_execution : attempt_id
  operation_contract |o--o{ step_submission : contract_id
  plan_item |o--o{ execution : plan_item_id
  project ||--o{ run_batch : project_id
  run_batch ||--o{ execution_attempt : batch_id
  step_execution |o--o{ manual_review : attempt_id_step_execution_id
  step_execution ||--o{ artifact : step_execution_id
  step_execution ||--o{ assertion_result : step_execution_id
  step_execution ||--o{ run_variable : attempt_id_source_step_id
  step_execution ||--o{ step_submission : step_execution_id
  step_execution ||--o{ wait_condition : step_execution_id
  system_endpoint |o--o{ step_execution : endpoint_id
  test_case ||--o{ execution : case_id
  test_plan |o--o{ run_batch : plan_id
```

### artifact

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| step_execution_id | uuid | ○ | → step_execution |
| kind | artifact_kind（screenshot / trace / log / query_result / attachment） | ○ |  |
| name | text | ○ |  |
| status | artifact_status（pending / available / unavailable / withheld / expired） | ○ |  |
| status_reason | text |  |  |
| storage_key | text |  | UNIQUE |
| content_type | text |  |  |
| size_bytes | bigint |  |  |
| sha256 | text |  |  |
| restricted | boolean | ○ |  |
| created_at | timestamp with time zone | ○ |  |
| fetch_attempts | smallint | ○ |  |
| fetch_after | timestamp with time zone |  |  |

検査制約: `artifact_available_has_file`、`artifact_reason`

### assertion_result

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| step_execution_id | uuid | ○ | → step_execution |
| name | text | ○ |  |
| rule | jsonb | ○ |  |
| expected | jsonb |  |  |
| actual | jsonb |  |  |
| verdict | verdict（PASS / FAIL / ERROR / SKIP / PENDING / REVIEW） | ○ |  |
| reason | text | ○ |  |
| engine_version | integer | ○ |  |
| created_at | timestamp with time zone | ○ |  |

### attempt_asset

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| project_id | uuid | ○ |  |
| attempt_id | uuid | ○ | PK → execution_attempt |
| revision_id | uuid | ○ | PK → asset_revision |

### execution

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| plan_item_id | uuid |  | → plan_item |
| case_id | uuid | ○ | → test_case |
| environment_id | uuid | ○ | → environment |
| first_verdict | verdict（PASS / FAIL / ERROR / SKIP / PENDING / REVIEW） | ○ |  |
| latest_verdict | verdict（PASS / FAIL / ERROR / SKIP / PENDING / REVIEW） | ○ |  |
| first_judged_at | timestamp with time zone |  |  |
| attempt_count | integer | ○ |  |
| created_at | timestamp with time zone | ○ |  |
| version | integer | ○ |  |

一意: `project_id, id`

### execution_attempt

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| execution_id | uuid | ○ | → execution |
| batch_id | uuid | ○ | → run_batch |
| queue_no | bigint | ○ |  |
| attempt_no | integer | ○ |  |
| requested_by | uuid | ○ | → app_user |
| spec_revision_id | uuid | ○ | → asset_revision |
| case_revision_id | uuid | ○ | → asset_revision |
| business_days | date[] |  |  |
| planned_days | date[] |  |  |
| intent | control_intent（RUN / PAUSE / CANCEL） | ○ |  |
| status | attempt_status（READY / RUNNING / WAITING / RECONCILE / PAUSING / PAUSED / CANCELLING / CANCELLED / COMPLETED / ERROR） | ○ |  |
| verdict | verdict（PASS / FAIL / ERROR / SKIP / PENDING / REVIEW） | ○ |  |
| manual_verdict | verdict（PASS / FAIL / ERROR / SKIP / PENDING / REVIEW） |  |  |
| keep_evidence | boolean | ○ |  |
| restored_at | timestamp with time zone |  |  |
| started_at | timestamp with time zone |  |  |
| finished_at | timestamp with time zone |  |  |
| created_at | timestamp with time zone | ○ |  |
| version | integer | ○ |  |

一意: `execution_id, attempt_no`、`project_id, id`、`execution_id（条件付き）`

### external_signal

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| environment_id | uuid | ○ | → environment |
| key | text | ○ |  |
| dedupe_key | text | ○ |  |
| payload | jsonb | ○ |  |
| received_at | timestamp with time zone | ○ |  |

一意: `environment_id, key, dedupe_key`

### failure_note

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| attempt_id | uuid | ○ | → execution_attempt |
| cause | failure_cause（product_defect / case_defect / automation_defect / data_defect / environment / external_system / investigating） | ○ |  |
| ticket_id | text |  |  |
| ticket_url | text |  |  |
| comment | text | ○ |  |
| author_id | uuid | ○ | → app_user |
| at | timestamp with time zone | ○ |  |

検査制約: `failure_note_url`

### manual_review

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| attempt_id | uuid | ○ | → execution_attempt → step_execution |
| step_execution_id | uuid |  | → step_execution |
| verdict | verdict（PASS / FAIL / ERROR / SKIP / PENDING / REVIEW） |  |  |
| comment | text | ○ |  |
| reviewer_id | uuid | ○ | → app_user |
| reviewed_at | timestamp with time zone | ○ |  |

検査制約: `manual_review_verdict`

### run_batch

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| plan_id | uuid |  | → test_plan |
| environment_id | uuid | ○ | → environment |
| requested_by | uuid | ○ | → app_user |
| idempotency_key | text | ○ |  |
| max_concurrency | integer |  |  |
| evidence_policy | jsonb | ○ |  |
| created_at | timestamp with time zone | ○ |  |

一意: `project_id, idempotency_key`、`project_id, id`

### run_variable

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| attempt_id | uuid | ○ | PK → execution_attempt → step_execution |
| name | text | ○ | PK |
| value | jsonb | ○ |  |
| sensitive | boolean | ○ |  |
| source_step_id | uuid | ○ | → step_execution |
| created_at | timestamp with time zone | ○ |  |

### step_execution

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ |  |
| attempt_id | uuid | ○ | → execution_attempt |
| step_path | text | ○ |  |
| kind | step_kind（operation / verify / set_variable / wait / manual / procedure / branch） | ○ |  |
| endpoint_id | uuid |  | → system_endpoint |
| status | step_status（BLOCKED / READY / SUBMITTING / RUNNING / WAITING / RECONCILE / COMPLETED / ERROR / SKIPPED / CANCELLED） | ○ |  |
| side_effect | side_effect（read / write / unclassified） | ○ |  |
| outcome_uncertain | boolean | ○ |  |
| verdict | verdict（PASS / FAIL / ERROR / SKIP / PENDING / REVIEW） | ○ |  |
| reason | text |  |  |
| planned_at | timestamp with time zone |  |  |
| expected_business_date | date |  |  |
| observed_business_date | date |  |  |
| input | jsonb |  |  |
| output | jsonb |  |  |
| error | jsonb |  |  |
| builds | jsonb |  |  |
| next_check_at | timestamp with time zone |  |  |
| started_at | timestamp with time zone |  |  |
| finished_at | timestamp with time zone |  |  |
| version | integer | ○ |  |

一意: `attempt_id, step_path`、`attempt_id, id`、`project_id, id`

### step_submission

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| request_id | uuid | ○ | PK |
| step_execution_id | uuid | ○ | → step_execution |
| submission_no | integer | ○ |  |
| contract_id | uuid |  | → operation_contract |
| api_base_url | text | ○ |  |
| auth_secret_id | uuid |  |  |
| external_run_id | text |  |  |
| external_steps | jsonb |  |  |
| outcome | submission_outcome（pending / accepted / not_accepted / rejected / unknown / reconciled_done / reconciled_not_executed） | ○ |  |
| reconciliation | jsonb |  |  |
| reconciled_by | uuid |  | → app_user |
| submitted_at | timestamp with time zone | ○ |  |
| deadline_at | timestamp with time zone | ○ |  |
| settled_at | timestamp with time zone |  |  |

一意: `step_execution_id, submission_no`

### wait_condition

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| step_execution_id | uuid | ○ | → step_execution |
| position | integer | ○ |  |
| kind | wait_kind（datetime / business_date / query / signal / manual / batch） | ○ |  |
| config | jsonb | ○ |  |
| satisfied_at | timestamp with time zone |  |  |
| satisfied_by | uuid |  | → app_user |
| last_evaluated_at | timestamp with time zone |  |  |
| last_evidence | jsonb |  |  |
| evaluation_count | integer | ○ |  |
| deadline_at | timestamp with time zone |  |  |

## 共通基盤

```mermaid
erDiagram
  api_token |o--o{ audit_log : token_id
  app_user |o--o{ audit_log : actor_id
  app_user ||--o{ idempotency_record : user_id
  app_user ||--o{ import_job : created_by
  app_user ||--o{ user_preference : user_id
  project |o--o{ audit_log : project_id
  project ||--o{ import_job : project_id
```

### audit_log

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| at | timestamp with time zone | ○ |  |
| project_id | uuid |  | → project |
| actor_id | uuid |  | → app_user |
| token_id | uuid |  | → api_token |
| channel | text | ○ |  |
| action | text | ○ |  |
| target_type | text |  |  |
| target_id | text |  |  |
| outcome | text | ○ |  |
| request_id | text |  |  |
| detail | jsonb |  |  |

### idempotency_record

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| user_id | uuid | ○ | PK → app_user |
| key | text | ○ | PK |
| request_hash | text | ○ |  |
| status | text | ○ |  |
| response | jsonb |  |  |
| expires_at | timestamp with time zone | ○ |  |

### import_job

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| id | uuid | ○ | PK |
| project_id | uuid | ○ | → project |
| format | text | ○ |  |
| status | import_status（previewed / applied / discarded / expired） | ○ |  |
| plan | jsonb | ○ |  |
| created_by | uuid | ○ | → app_user |
| created_at | timestamp with time zone | ○ |  |
| applied_at | timestamp with time zone |  |  |
| expires_at | timestamp with time zone | ○ |  |

### user_preference

| 列 | 型 | 必須 | キー・参照 |
|---|---|---|---|
| user_id | uuid | ○ | PK → app_user |
| scope | text | ○ | PK |
| value | jsonb | ○ |  |
| updated_at | timestamp with time zone | ○ |  |
