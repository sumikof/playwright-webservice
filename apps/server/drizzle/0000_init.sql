CREATE TYPE "public"."identity_provider" AS ENUM('local', 'ldap', 'oidc');--> statement-breakpoint
CREATE TYPE "public"."project_role" AS ENUM('admin', 'designer', 'executor', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."operation_kind" AS ENUM('scenario', 'query');--> statement-breakpoint
CREATE TYPE "public"."side_effect" AS ENUM('read', 'write', 'unclassified');--> statement-breakpoint
CREATE TYPE "public"."state_kind" AS ENUM('business_date', 'batch', 'health', 'build');--> statement-breakpoint
CREATE TYPE "public"."state_source" AS ENUM('api', 'query', 'screen', 'manual', 'notification');--> statement-breakpoint
CREATE TYPE "public"."asset_type" AS ENUM('spec', 'case', 'shared_data', 'environment', 'suite', 'plan');--> statement-breakpoint
CREATE TYPE "public"."column_role" AS ENUM('input', 'expected', 'attribute');--> statement-breakpoint
CREATE TYPE "public"."column_type" AS ENUM('text', 'number', 'boolean', 'date', 'select');--> statement-breakpoint
CREATE TYPE "public"."generation_method" AS ENUM('boundary', 'equivalence', 'decision_table', 'all_combinations', 'pairwise', 'state_transition');--> statement-breakpoint
CREATE TYPE "public"."plan_status" AS ENUM('draft', 'active', 'closed');--> statement-breakpoint
CREATE TYPE "public"."spec_kind" AS ENUM('integration', 'scenario', 'procedure');--> statement-breakpoint
CREATE TYPE "public"."step_kind" AS ENUM('operation', 'verify', 'set_variable', 'wait', 'manual', 'procedure', 'branch');--> statement-breakpoint
CREATE TYPE "public"."artifact_kind" AS ENUM('screenshot', 'trace', 'log', 'query_result', 'attachment');--> statement-breakpoint
CREATE TYPE "public"."artifact_status" AS ENUM('available', 'unavailable', 'withheld', 'expired');--> statement-breakpoint
CREATE TYPE "public"."attempt_status" AS ENUM('READY', 'RUNNING', 'WAITING', 'RECONCILE', 'PAUSING', 'PAUSED', 'CANCELLING', 'CANCELLED', 'COMPLETED', 'ERROR');--> statement-breakpoint
CREATE TYPE "public"."control_intent" AS ENUM('RUN', 'PAUSE', 'CANCEL');--> statement-breakpoint
CREATE TYPE "public"."failure_cause" AS ENUM('product_defect', 'case_defect', 'automation_defect', 'data_defect', 'environment', 'external_system', 'investigating');--> statement-breakpoint
CREATE TYPE "public"."step_status" AS ENUM('BLOCKED', 'READY', 'SUBMITTING', 'RUNNING', 'WAITING', 'RECONCILE', 'COMPLETED', 'ERROR', 'SKIPPED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."submission_outcome" AS ENUM('pending', 'accepted', 'not_accepted', 'rejected', 'unknown', 'reconciled_done', 'reconciled_not_executed');--> statement-breakpoint
CREATE TYPE "public"."verdict" AS ENUM('PASS', 'FAIL', 'ERROR', 'SKIP', 'PENDING', 'REVIEW');--> statement-breakpoint
CREATE TYPE "public"."wait_kind" AS ENUM('datetime', 'business_date', 'query', 'signal', 'manual', 'batch');--> statement-breakpoint
CREATE TYPE "public"."import_status" AS ENUM('previewed', 'applied', 'discarded', 'expired');--> statement-breakpoint
CREATE TABLE "api_token" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"role" "project_role" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_token_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "api_token_expiry" CHECK ("api_token"."expires_at" > "api_token"."created_at")
);
--> statement-breakpoint
CREATE TABLE "app_user" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"display_name" text NOT NULL,
	"email" text,
	"is_system_admin" boolean DEFAULT false NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "group_mapping" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"issuer" text NOT NULL,
	"external_group" text NOT NULL,
	"role" "project_role" NOT NULL,
	CONSTRAINT "group_mapping_project_id_issuer_external_group_unique" UNIQUE("project_id","issuer","external_group")
);
--> statement-breakpoint
CREATE TABLE "local_credential" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"login_name" text NOT NULL,
	"password_hash" text NOT NULL,
	"must_change" boolean DEFAULT false NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "local_credential_login_name_unique" UNIQUE("login_name")
);
--> statement-breakpoint
CREATE TABLE "project" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "project_member" (
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "project_role" NOT NULL,
	"via_group" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_member_project_id_user_id_via_group_pk" PRIMARY KEY("project_id","user_id","via_group")
);
--> statement-breakpoint
CREATE TABLE "user_identity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" "identity_provider" NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"linked_by" uuid,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_identity_issuer_subject_unique" UNIQUE("issuer","subject")
);
--> statement-breakpoint
CREATE TABLE "user_session" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"identity_id" uuid,
	"csrf_token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "business_calendar" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"closed_weekdays" integer[] DEFAULT '{0,6}'::int[] NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "business_calendar_project_id_name_unique" UNIQUE("project_id","name"),
	CONSTRAINT "business_calendar_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "calendar_exception" (
	"calendar_id" uuid NOT NULL,
	"day" date NOT NULL,
	"is_business_day" boolean NOT NULL,
	"note" text,
	CONSTRAINT "calendar_exception_calendar_id_day_pk" PRIMARY KEY("calendar_id","day")
);
--> statement-breakpoint
CREATE TABLE "endpoint_operation" (
	"project_id" uuid NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"contract_id" uuid NOT NULL,
	"last_synced_at" timestamp with time zone NOT NULL,
	"missing_since" timestamp with time zone,
	CONSTRAINT "endpoint_operation_endpoint_id_operation_id_pk" PRIMARY KEY("endpoint_id","operation_id")
);
--> statement-breakpoint
CREATE TABLE "environment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"calendar_id" uuid,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "environment_project_id_name_unique" UNIQUE("project_id","name"),
	CONSTRAINT "environment_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "environment_observation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"system_id" uuid,
	"kind" "state_kind" NOT NULL,
	"key" text DEFAULT '' NOT NULL,
	"value" jsonb,
	"error" text,
	"source" "state_source" NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"recorded_by" uuid
);
--> statement-breakpoint
CREATE TABLE "environment_value" (
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb,
	"secret_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "environment_value_environment_id_key_pk" PRIMARY KEY("environment_id","key"),
	CONSTRAINT "environment_value_one_of" CHECK (("environment_value"."value" is null) <> ("environment_value"."secret_id" is null))
);
--> statement-breakpoint
CREATE TABLE "operation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"system_id" uuid NOT NULL,
	"kind" "operation_kind" NOT NULL,
	"external_id" text NOT NULL,
	"summary" text NOT NULL,
	"category" text,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"side_effect" "side_effect" DEFAULT 'unclassified' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "operation_system_id_kind_external_id_unique" UNIQUE("system_id","kind","external_id"),
	CONSTRAINT "operation_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "operation_contract" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operation_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"input_schema" jsonb NOT NULL,
	"output_schema" jsonb NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operation_contract_operation_id_content_hash_unique" UNIQUE("operation_id","content_hash"),
	CONSTRAINT "operation_contract_operation_id_id_unique" UNIQUE("operation_id","id")
);
--> statement-breakpoint
CREATE TABLE "secret" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"key_id" text NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "secret_project_id_name_unique" UNIQUE("project_id","name"),
	CONSTRAINT "secret_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "system_endpoint" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"system_id" uuid NOT NULL,
	"api_base_url" text NOT NULL,
	"auth_secret_id" uuid,
	"max_concurrency" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"capabilities" text[] DEFAULT '{}'::text[] NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "system_endpoint_environment_id_system_id_unique" UNIQUE("environment_id","system_id"),
	CONSTRAINT "system_endpoint_project_id_id_unique" UNIQUE("project_id","id"),
	CONSTRAINT "system_endpoint_concurrency" CHECK ("system_endpoint"."max_concurrency" between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "target_system" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "target_system_project_id_code_unique" UNIQUE("project_id","code"),
	CONSTRAINT "target_system_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "assertion" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"spec_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"name" text NOT NULL,
	"rule" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "asset_change" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"asset_type" "asset_type" NOT NULL,
	"asset_id" uuid NOT NULL,
	"to_version" integer NOT NULL,
	"diff" jsonb NOT NULL,
	"actor_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_change_asset_type_asset_id_to_version_unique" UNIQUE("asset_type","asset_id","to_version")
);
--> statement-breakpoint
CREATE TABLE "asset_revision" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"asset_type" "asset_type" NOT NULL,
	"asset_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"content_hash" text NOT NULL,
	"content" jsonb NOT NULL,
	"label" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_revision_asset_type_asset_id_revision_unique" UNIQUE("asset_type","asset_id","revision"),
	CONSTRAINT "asset_revision_asset_type_asset_id_content_hash_unique" UNIQUE("asset_type","asset_id","content_hash"),
	CONSTRAINT "asset_revision_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "case_generation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"spec_id" uuid NOT NULL,
	"method" "generation_method" NOT NULL,
	"algorithm_version" integer NOT NULL,
	"seed" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"excluded" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "case_generation_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "coverage_link" (
	"project_id" uuid NOT NULL,
	"condition_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	CONSTRAINT "coverage_link_condition_id_case_id_pk" PRIMARY KEY("condition_id","case_id")
);
--> statement-breakpoint
CREATE TABLE "folder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"parent_id" uuid,
	"kind" "spec_kind" NOT NULL,
	"name" text NOT NULL,
	"position" double precision DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "folder_project_id_id_unique" UNIQUE("project_id","id"),
	CONSTRAINT "folder_project_id_kind_parent_id_name_unique" UNIQUE NULLS NOT DISTINCT("project_id","kind","parent_id","name")
);
--> statement-breakpoint
CREATE TABLE "plan_asset" (
	"project_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "plan_asset_plan_id_revision_id_pk" PRIMARY KEY("plan_id","revision_id")
);
--> statement-breakpoint
CREATE TABLE "plan_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"spec_revision_id" uuid,
	"case_revision_id" uuid,
	"assignee_id" uuid,
	"planned_on" date,
	"removed_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "plan_item_plan_id_case_id_unique" UNIQUE("plan_id","case_id"),
	CONSTRAINT "plan_item_project_id_id_unique" UNIQUE("project_id","id"),
	CONSTRAINT "plan_item_frozen_together" CHECK (("plan_item"."spec_revision_id" is null) = ("plan_item"."case_revision_id" is null))
);
--> statement-breakpoint
CREATE TABLE "requirement" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"parent_id" uuid,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"excluded_reason" text,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "requirement_project_id_code_unique" UNIQUE("project_id","code"),
	CONSTRAINT "requirement_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "shared_data_row" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"set_id" uuid NOT NULL,
	"key" text NOT NULL,
	"environment_id" uuid,
	"values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "shared_data_row_set_id_key_environment_id_unique" UNIQUE NULLS NOT DISTINCT("set_id","key","environment_id")
);
--> statement-breakpoint
CREATE TABLE "shared_data_set" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "shared_data_set_project_id_code_unique" UNIQUE("project_id","code"),
	CONSTRAINT "shared_data_set_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "spec_column" (
	"spec_id" uuid NOT NULL,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"role" "column_role" NOT NULL,
	"type" "column_type" NOT NULL,
	"required" boolean DEFAULT false NOT NULL,
	"sensitive" boolean DEFAULT false NOT NULL,
	"constraints" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"position" double precision NOT NULL,
	CONSTRAINT "spec_column_spec_id_key_pk" PRIMARY KEY("spec_id","key")
);
--> statement-breakpoint
CREATE TABLE "step_dependency" (
	"spec_id" uuid NOT NULL,
	"from_step_id" uuid NOT NULL,
	"to_step_id" uuid NOT NULL,
	"branch" text DEFAULT '' NOT NULL,
	CONSTRAINT "step_dependency_from_step_id_to_step_id_pk" PRIMARY KEY("from_step_id","to_step_id"),
	CONSTRAINT "step_dependency_not_self" CHECK ("step_dependency"."from_step_id" <> "step_dependency"."to_step_id")
);
--> statement-breakpoint
CREATE TABLE "suite_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"suite_id" uuid NOT NULL,
	"spec_id" uuid NOT NULL,
	"case_id" uuid,
	"position" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "suite_item_suite_id_spec_id_case_id_unique" UNIQUE NULLS NOT DISTINCT("suite_id","spec_id","case_id")
);
--> statement-breakpoint
CREATE TABLE "test_case" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"spec_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"assignee_id" uuid,
	"content_hash" text DEFAULT '' NOT NULL,
	"position" double precision NOT NULL,
	"generation_id" uuid,
	"deleted_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "test_case_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "test_condition" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"requirement_id" uuid,
	"spec_id" uuid,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"technique" text,
	"excluded_reason" text,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "test_condition_project_id_code_unique" UNIQUE("project_id","code"),
	CONSTRAINT "test_condition_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "test_plan" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"environment_id" uuid NOT NULL,
	"target_build" text,
	"status" "plan_status" DEFAULT 'draft' NOT NULL,
	"starts_on" date,
	"ends_on" date,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "test_plan_project_id_code_unique" UNIQUE("project_id","code"),
	CONSTRAINT "test_plan_project_id_id_unique" UNIQUE("project_id","id"),
	CONSTRAINT "test_plan_period" CHECK ("test_plan"."ends_on" >= "test_plan"."starts_on")
);
--> statement-breakpoint
CREATE TABLE "test_spec" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"folder_id" uuid,
	"kind" "spec_kind" NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"content_hash" text DEFAULT '' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "test_spec_project_id_code_unique" UNIQUE("project_id","code"),
	CONSTRAINT "test_spec_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "test_step" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"spec_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"kind" "step_kind" NOT NULL,
	"operation_id" uuid,
	"procedure_id" uuid,
	"day_offset" integer DEFAULT 0 NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"position" double precision NOT NULL,
	CONSTRAINT "test_step_spec_id_key_unique" UNIQUE("spec_id","key"),
	CONSTRAINT "test_step_spec_id_id_unique" UNIQUE("spec_id","id"),
	CONSTRAINT "test_step_target" CHECK (("test_step"."kind" = 'operation') = ("test_step"."operation_id" is not null) and ("test_step"."kind" = 'procedure') = ("test_step"."procedure_id" is not null)),
	CONSTRAINT "test_step_not_self" CHECK ("test_step"."procedure_id" is distinct from "test_step"."spec_id")
);
--> statement-breakpoint
CREATE TABLE "test_suite" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "test_suite_project_id_code_unique" UNIQUE("project_id","code"),
	CONSTRAINT "test_suite_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "artifact" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"step_execution_id" uuid NOT NULL,
	"kind" "artifact_kind" NOT NULL,
	"name" text NOT NULL,
	"status" "artifact_status" NOT NULL,
	"status_reason" text,
	"storage_key" text,
	"content_type" text,
	"size_bytes" bigint,
	"sha256" text,
	"restricted" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifact_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "artifact_available_has_file" CHECK ("artifact"."status" <> 'available' or ("artifact"."storage_key" is not null and "artifact"."sha256" is not null)),
	CONSTRAINT "artifact_reason" CHECK ("artifact"."status" = 'available' or "artifact"."status_reason" is not null)
);
--> statement-breakpoint
CREATE TABLE "assertion_result" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"step_execution_id" uuid NOT NULL,
	"name" text NOT NULL,
	"rule" jsonb NOT NULL,
	"expected" jsonb,
	"actual" jsonb,
	"verdict" "verdict" NOT NULL,
	"reason" text NOT NULL,
	"engine_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "attempt_asset" (
	"project_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	CONSTRAINT "attempt_asset_attempt_id_revision_id_pk" PRIMARY KEY("attempt_id","revision_id")
);
--> statement-breakpoint
CREATE TABLE "execution" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"plan_item_id" uuid,
	"case_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"first_verdict" "verdict" DEFAULT 'PENDING' NOT NULL,
	"latest_verdict" "verdict" DEFAULT 'PENDING' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "execution_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "execution_attempt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"execution_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"requested_by" uuid NOT NULL,
	"spec_revision_id" uuid NOT NULL,
	"case_revision_id" uuid NOT NULL,
	"intent" "control_intent" DEFAULT 'RUN' NOT NULL,
	"status" "attempt_status" DEFAULT 'READY' NOT NULL,
	"verdict" "verdict" DEFAULT 'PENDING' NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "execution_attempt_execution_id_attempt_no_unique" UNIQUE("execution_id","attempt_no"),
	CONSTRAINT "execution_attempt_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "external_signal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"key" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_signal_environment_id_key_dedupe_key_unique" UNIQUE("environment_id","key","dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "failure_note" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"cause" "failure_cause" NOT NULL,
	"ticket_id" text,
	"ticket_url" text,
	"comment" text DEFAULT '' NOT NULL,
	"author_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "failure_note_url" CHECK ("failure_note"."ticket_url" is null or "failure_note"."ticket_url" ~ '^https?://')
);
--> statement-breakpoint
CREATE TABLE "manual_review" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"step_execution_id" uuid,
	"verdict" "verdict" NOT NULL,
	"comment" text NOT NULL,
	"reviewer_id" uuid NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manual_review_verdict" CHECK ("manual_review"."verdict" in ('PASS', 'FAIL', 'SKIP'))
);
--> statement-breakpoint
CREATE TABLE "run_batch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"plan_id" uuid,
	"environment_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"max_concurrency" integer,
	"evidence_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_batch_project_id_idempotency_key_unique" UNIQUE("project_id","idempotency_key"),
	CONSTRAINT "run_batch_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "run_variable" (
	"attempt_id" uuid NOT NULL,
	"name" text NOT NULL,
	"value" jsonb NOT NULL,
	"sensitive" boolean DEFAULT false NOT NULL,
	"source_step_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_variable_attempt_id_name_pk" PRIMARY KEY("attempt_id","name")
);
--> statement-breakpoint
CREATE TABLE "step_execution" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"step_path" text NOT NULL,
	"kind" "step_kind" NOT NULL,
	"endpoint_id" uuid,
	"status" "step_status" DEFAULT 'BLOCKED' NOT NULL,
	"side_effect" "side_effect" NOT NULL,
	"outcome_uncertain" boolean DEFAULT false NOT NULL,
	"verdict" "verdict" DEFAULT 'PENDING' NOT NULL,
	"reason" text,
	"planned_at" timestamp with time zone,
	"expected_business_date" date,
	"observed_business_date" date,
	"input" jsonb,
	"output" jsonb,
	"error" jsonb,
	"next_check_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "step_execution_attempt_id_step_path_unique" UNIQUE("attempt_id","step_path"),
	CONSTRAINT "step_execution_attempt_id_id_unique" UNIQUE("attempt_id","id"),
	CONSTRAINT "step_execution_project_id_id_unique" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "step_submission" (
	"request_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"step_execution_id" uuid NOT NULL,
	"submission_no" integer NOT NULL,
	"contract_id" uuid,
	"api_base_url" text NOT NULL,
	"api_build" text,
	"external_run_id" text,
	"outcome" "submission_outcome" DEFAULT 'pending' NOT NULL,
	"reconciliation" jsonb,
	"reconciled_by" uuid,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "step_submission_step_execution_id_submission_no_unique" UNIQUE("step_execution_id","submission_no")
);
--> statement-breakpoint
CREATE TABLE "wait_condition" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"step_execution_id" uuid NOT NULL,
	"kind" "wait_kind" NOT NULL,
	"config" jsonb NOT NULL,
	"satisfied_at" timestamp with time zone,
	"satisfied_by" uuid,
	"last_evaluated_at" timestamp with time zone,
	"last_evidence" jsonb,
	"evaluation_count" integer DEFAULT 0 NOT NULL,
	"deadline_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" uuid,
	"actor_id" uuid,
	"token_id" uuid,
	"channel" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"outcome" text NOT NULL,
	"request_id" text,
	"detail" jsonb
);
--> statement-breakpoint
CREATE TABLE "idempotency_record" (
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status" text NOT NULL,
	"response" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "idempotency_record_user_id_key_pk" PRIMARY KEY("user_id","key")
);
--> statement-breakpoint
CREATE TABLE "import_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"format" text NOT NULL,
	"status" "import_status" DEFAULT 'previewed' NOT NULL,
	"plan" jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_preference" (
	"user_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_preference_user_id_scope_pk" PRIMARY KEY("user_id","scope")
);
--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_mapping" ADD CONSTRAINT "group_mapping_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_credential" ADD CONSTRAINT "local_credential_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member" ADD CONSTRAINT "project_member_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member" ADD CONSTRAINT "project_member_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identity" ADD CONSTRAINT "user_identity_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identity" ADD CONSTRAINT "user_identity_linked_by_app_user_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_session" ADD CONSTRAINT "user_session_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_session" ADD CONSTRAINT "user_session_identity_id_user_identity_id_fk" FOREIGN KEY ("identity_id") REFERENCES "public"."user_identity"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_calendar" ADD CONSTRAINT "business_calendar_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_exception" ADD CONSTRAINT "calendar_exception_calendar_id_business_calendar_id_fk" FOREIGN KEY ("calendar_id") REFERENCES "public"."business_calendar"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "endpoint_operation" ADD CONSTRAINT "endpoint_operation_project_id_endpoint_id_system_endpoint_project_id_id_fk" FOREIGN KEY ("project_id","endpoint_id") REFERENCES "public"."system_endpoint"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "endpoint_operation" ADD CONSTRAINT "endpoint_operation_project_id_operation_id_operation_project_id_id_fk" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."operation"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "endpoint_operation" ADD CONSTRAINT "endpoint_operation_operation_id_contract_id_operation_contract_operation_id_id_fk" FOREIGN KEY ("operation_id","contract_id") REFERENCES "public"."operation_contract"("operation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment" ADD CONSTRAINT "environment_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment" ADD CONSTRAINT "environment_project_id_calendar_id_business_calendar_project_id_id_fk" FOREIGN KEY ("project_id","calendar_id") REFERENCES "public"."business_calendar"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_observation" ADD CONSTRAINT "environment_observation_recorded_by_app_user_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_observation" ADD CONSTRAINT "environment_observation_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_observation" ADD CONSTRAINT "environment_observation_project_id_system_id_target_system_project_id_id_fk" FOREIGN KEY ("project_id","system_id") REFERENCES "public"."target_system"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_value" ADD CONSTRAINT "environment_value_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_value" ADD CONSTRAINT "environment_value_project_id_secret_id_secret_project_id_id_fk" FOREIGN KEY ("project_id","secret_id") REFERENCES "public"."secret"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation" ADD CONSTRAINT "operation_project_id_system_id_target_system_project_id_id_fk" FOREIGN KEY ("project_id","system_id") REFERENCES "public"."target_system"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_contract" ADD CONSTRAINT "operation_contract_operation_id_operation_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret" ADD CONSTRAINT "secret_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret" ADD CONSTRAINT "secret_updated_by_app_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_endpoint" ADD CONSTRAINT "system_endpoint_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_endpoint" ADD CONSTRAINT "system_endpoint_project_id_system_id_target_system_project_id_id_fk" FOREIGN KEY ("project_id","system_id") REFERENCES "public"."target_system"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_endpoint" ADD CONSTRAINT "system_endpoint_project_id_auth_secret_id_secret_project_id_id_fk" FOREIGN KEY ("project_id","auth_secret_id") REFERENCES "public"."secret"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "target_system" ADD CONSTRAINT "target_system_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assertion" ADD CONSTRAINT "assertion_spec_id_step_id_test_step_spec_id_id_fk" FOREIGN KEY ("spec_id","step_id") REFERENCES "public"."test_step"("spec_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_change" ADD CONSTRAINT "asset_change_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_change" ADD CONSTRAINT "asset_change_actor_id_app_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_revision" ADD CONSTRAINT "asset_revision_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_revision" ADD CONSTRAINT "asset_revision_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_generation" ADD CONSTRAINT "case_generation_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_generation" ADD CONSTRAINT "case_generation_project_id_spec_id_test_spec_project_id_id_fk" FOREIGN KEY ("project_id","spec_id") REFERENCES "public"."test_spec"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coverage_link" ADD CONSTRAINT "coverage_link_project_id_condition_id_test_condition_project_id_id_fk" FOREIGN KEY ("project_id","condition_id") REFERENCES "public"."test_condition"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coverage_link" ADD CONSTRAINT "coverage_link_project_id_case_id_test_case_project_id_id_fk" FOREIGN KEY ("project_id","case_id") REFERENCES "public"."test_case"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder" ADD CONSTRAINT "folder_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder" ADD CONSTRAINT "folder_project_id_parent_id_folder_project_id_id_fk" FOREIGN KEY ("project_id","parent_id") REFERENCES "public"."folder"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_asset" ADD CONSTRAINT "plan_asset_project_id_plan_id_test_plan_project_id_id_fk" FOREIGN KEY ("project_id","plan_id") REFERENCES "public"."test_plan"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_asset" ADD CONSTRAINT "plan_asset_project_id_revision_id_asset_revision_project_id_id_fk" FOREIGN KEY ("project_id","revision_id") REFERENCES "public"."asset_revision"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_item" ADD CONSTRAINT "plan_item_assignee_id_app_user_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_item" ADD CONSTRAINT "plan_item_project_id_plan_id_test_plan_project_id_id_fk" FOREIGN KEY ("project_id","plan_id") REFERENCES "public"."test_plan"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_item" ADD CONSTRAINT "plan_item_project_id_case_id_test_case_project_id_id_fk" FOREIGN KEY ("project_id","case_id") REFERENCES "public"."test_case"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_item" ADD CONSTRAINT "plan_item_project_id_spec_revision_id_asset_revision_project_id_id_fk" FOREIGN KEY ("project_id","spec_revision_id") REFERENCES "public"."asset_revision"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_item" ADD CONSTRAINT "plan_item_project_id_case_revision_id_asset_revision_project_id_id_fk" FOREIGN KEY ("project_id","case_revision_id") REFERENCES "public"."asset_revision"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requirement" ADD CONSTRAINT "requirement_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requirement" ADD CONSTRAINT "requirement_project_id_parent_id_requirement_project_id_id_fk" FOREIGN KEY ("project_id","parent_id") REFERENCES "public"."requirement"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_data_row" ADD CONSTRAINT "shared_data_row_project_id_set_id_shared_data_set_project_id_id_fk" FOREIGN KEY ("project_id","set_id") REFERENCES "public"."shared_data_set"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_data_row" ADD CONSTRAINT "shared_data_row_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_data_set" ADD CONSTRAINT "shared_data_set_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spec_column" ADD CONSTRAINT "spec_column_spec_id_test_spec_id_fk" FOREIGN KEY ("spec_id") REFERENCES "public"."test_spec"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_dependency" ADD CONSTRAINT "step_dependency_spec_id_from_step_id_test_step_spec_id_id_fk" FOREIGN KEY ("spec_id","from_step_id") REFERENCES "public"."test_step"("spec_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_dependency" ADD CONSTRAINT "step_dependency_spec_id_to_step_id_test_step_spec_id_id_fk" FOREIGN KEY ("spec_id","to_step_id") REFERENCES "public"."test_step"("spec_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suite_item" ADD CONSTRAINT "suite_item_project_id_suite_id_test_suite_project_id_id_fk" FOREIGN KEY ("project_id","suite_id") REFERENCES "public"."test_suite"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suite_item" ADD CONSTRAINT "suite_item_project_id_spec_id_test_spec_project_id_id_fk" FOREIGN KEY ("project_id","spec_id") REFERENCES "public"."test_spec"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suite_item" ADD CONSTRAINT "suite_item_project_id_case_id_test_case_project_id_id_fk" FOREIGN KEY ("project_id","case_id") REFERENCES "public"."test_case"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_case" ADD CONSTRAINT "test_case_assignee_id_app_user_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_case" ADD CONSTRAINT "test_case_updated_by_app_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_case" ADD CONSTRAINT "test_case_project_id_generation_id_case_generation_project_id_id_fk" FOREIGN KEY ("project_id","generation_id") REFERENCES "public"."case_generation"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_case" ADD CONSTRAINT "test_case_project_id_spec_id_test_spec_project_id_id_fk" FOREIGN KEY ("project_id","spec_id") REFERENCES "public"."test_spec"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_condition" ADD CONSTRAINT "test_condition_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_condition" ADD CONSTRAINT "test_condition_project_id_requirement_id_requirement_project_id_id_fk" FOREIGN KEY ("project_id","requirement_id") REFERENCES "public"."requirement"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_condition" ADD CONSTRAINT "test_condition_project_id_spec_id_test_spec_project_id_id_fk" FOREIGN KEY ("project_id","spec_id") REFERENCES "public"."test_spec"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_plan" ADD CONSTRAINT "test_plan_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_plan" ADD CONSTRAINT "test_plan_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_spec" ADD CONSTRAINT "test_spec_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_spec" ADD CONSTRAINT "test_spec_project_id_folder_id_folder_project_id_id_fk" FOREIGN KEY ("project_id","folder_id") REFERENCES "public"."folder"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_step" ADD CONSTRAINT "test_step_project_id_spec_id_test_spec_project_id_id_fk" FOREIGN KEY ("project_id","spec_id") REFERENCES "public"."test_spec"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_step" ADD CONSTRAINT "test_step_project_id_operation_id_operation_project_id_id_fk" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."operation"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_step" ADD CONSTRAINT "test_step_project_id_procedure_id_test_spec_project_id_id_fk" FOREIGN KEY ("project_id","procedure_id") REFERENCES "public"."test_spec"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_suite" ADD CONSTRAINT "test_suite_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_project_id_step_execution_id_step_execution_project_id_id_fk" FOREIGN KEY ("project_id","step_execution_id") REFERENCES "public"."step_execution"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assertion_result" ADD CONSTRAINT "assertion_result_step_execution_id_step_execution_id_fk" FOREIGN KEY ("step_execution_id") REFERENCES "public"."step_execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempt_asset" ADD CONSTRAINT "attempt_asset_project_id_attempt_id_execution_attempt_project_id_id_fk" FOREIGN KEY ("project_id","attempt_id") REFERENCES "public"."execution_attempt"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attempt_asset" ADD CONSTRAINT "attempt_asset_project_id_revision_id_asset_revision_project_id_id_fk" FOREIGN KEY ("project_id","revision_id") REFERENCES "public"."asset_revision"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_project_id_batch_id_run_batch_project_id_id_fk" FOREIGN KEY ("project_id","batch_id") REFERENCES "public"."run_batch"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_project_id_plan_item_id_plan_item_project_id_id_fk" FOREIGN KEY ("project_id","plan_item_id") REFERENCES "public"."plan_item"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_project_id_case_id_test_case_project_id_id_fk" FOREIGN KEY ("project_id","case_id") REFERENCES "public"."test_case"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_requested_by_app_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_project_id_execution_id_execution_project_id_id_fk" FOREIGN KEY ("project_id","execution_id") REFERENCES "public"."execution"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_project_id_spec_revision_id_asset_revision_project_id_id_fk" FOREIGN KEY ("project_id","spec_revision_id") REFERENCES "public"."asset_revision"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_attempt" ADD CONSTRAINT "execution_attempt_project_id_case_revision_id_asset_revision_project_id_id_fk" FOREIGN KEY ("project_id","case_revision_id") REFERENCES "public"."asset_revision"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_signal" ADD CONSTRAINT "external_signal_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "failure_note" ADD CONSTRAINT "failure_note_author_id_app_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "failure_note" ADD CONSTRAINT "failure_note_project_id_attempt_id_execution_attempt_project_id_id_fk" FOREIGN KEY ("project_id","attempt_id") REFERENCES "public"."execution_attempt"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_review" ADD CONSTRAINT "manual_review_reviewer_id_app_user_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_review" ADD CONSTRAINT "manual_review_project_id_attempt_id_execution_attempt_project_id_id_fk" FOREIGN KEY ("project_id","attempt_id") REFERENCES "public"."execution_attempt"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_review" ADD CONSTRAINT "manual_review_attempt_id_step_execution_id_step_execution_attempt_id_id_fk" FOREIGN KEY ("attempt_id","step_execution_id") REFERENCES "public"."step_execution"("attempt_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_batch" ADD CONSTRAINT "run_batch_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_batch" ADD CONSTRAINT "run_batch_requested_by_app_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_batch" ADD CONSTRAINT "run_batch_project_id_plan_id_test_plan_project_id_id_fk" FOREIGN KEY ("project_id","plan_id") REFERENCES "public"."test_plan"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_batch" ADD CONSTRAINT "run_batch_project_id_environment_id_environment_project_id_id_fk" FOREIGN KEY ("project_id","environment_id") REFERENCES "public"."environment"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_variable" ADD CONSTRAINT "run_variable_attempt_id_execution_attempt_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."execution_attempt"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_variable" ADD CONSTRAINT "run_variable_attempt_id_source_step_id_step_execution_attempt_id_id_fk" FOREIGN KEY ("attempt_id","source_step_id") REFERENCES "public"."step_execution"("attempt_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_execution" ADD CONSTRAINT "step_execution_project_id_endpoint_id_system_endpoint_project_id_id_fk" FOREIGN KEY ("project_id","endpoint_id") REFERENCES "public"."system_endpoint"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_execution" ADD CONSTRAINT "step_execution_project_id_attempt_id_execution_attempt_project_id_id_fk" FOREIGN KEY ("project_id","attempt_id") REFERENCES "public"."execution_attempt"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_submission" ADD CONSTRAINT "step_submission_step_execution_id_step_execution_id_fk" FOREIGN KEY ("step_execution_id") REFERENCES "public"."step_execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_submission" ADD CONSTRAINT "step_submission_contract_id_operation_contract_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."operation_contract"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_submission" ADD CONSTRAINT "step_submission_reconciled_by_app_user_id_fk" FOREIGN KEY ("reconciled_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wait_condition" ADD CONSTRAINT "wait_condition_step_execution_id_step_execution_id_fk" FOREIGN KEY ("step_execution_id") REFERENCES "public"."step_execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wait_condition" ADD CONSTRAINT "wait_condition_satisfied_by_app_user_id_fk" FOREIGN KEY ("satisfied_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_id_app_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_token_id_api_token_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."api_token"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idempotency_record" ADD CONSTRAINT "idempotency_record_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_job" ADD CONSTRAINT "import_job_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_job" ADD CONSTRAINT "import_job_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_preference" ADD CONSTRAINT "user_preference_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_token_project_id_user_id_index" ON "api_token" USING btree ("project_id","user_id");--> statement-breakpoint
CREATE INDEX "project_member_user_id_index" ON "project_member" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_identity_user_id_index" ON "user_identity" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_session_user_id_index" ON "user_session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_session_expires_at_index" ON "user_session" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "endpoint_operation_operation_id_index" ON "endpoint_operation" USING btree ("operation_id");--> statement-breakpoint
CREATE INDEX "environment_observation_environment_id_kind_key_observed_at_index" ON "environment_observation" USING btree ("environment_id","kind","key","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "assertion_step_id_index" ON "assertion" USING btree ("step_id");--> statement-breakpoint
CREATE INDEX "coverage_link_case_id_index" ON "coverage_link" USING btree ("case_id");--> statement-breakpoint
CREATE INDEX "plan_item_case_id_index" ON "plan_item" USING btree ("case_id");--> statement-breakpoint
CREATE UNIQUE INDEX "test_case_code" ON "test_case" USING btree ("spec_id","code") WHERE "test_case"."deleted_at" is null and "test_case"."code" <> '';--> statement-breakpoint
CREATE INDEX "test_case_spec_id_position_index" ON "test_case" USING btree ("spec_id","position");--> statement-breakpoint
CREATE INDEX "artifact_step_execution_id_index" ON "artifact" USING btree ("step_execution_id");--> statement-breakpoint
CREATE INDEX "artifact_expires_at_index" ON "artifact" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "assertion_result_step_execution_id_index" ON "assertion_result" USING btree ("step_execution_id");--> statement-breakpoint
CREATE INDEX "execution_case_id_created_at_index" ON "execution" USING btree ("case_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "execution_batch_id_index" ON "execution" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "execution_plan_item_id_index" ON "execution" USING btree ("plan_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "execution_attempt_active" ON "execution_attempt" USING btree ("execution_id") WHERE "execution_attempt"."finished_at" is null;--> statement-breakpoint
CREATE INDEX "execution_attempt_project_id_status_index" ON "execution_attempt" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "failure_note_attempt_id_index" ON "failure_note" USING btree ("attempt_id");--> statement-breakpoint
CREATE INDEX "manual_review_attempt_id_index" ON "manual_review" USING btree ("attempt_id");--> statement-breakpoint
CREATE INDEX "step_execution_due" ON "step_execution" USING btree ("next_check_at") WHERE "step_execution"."next_check_at" is not null;--> statement-breakpoint
CREATE INDEX "step_execution_in_flight" ON "step_execution" USING btree ("endpoint_id") WHERE "step_execution"."status" in ('SUBMITTING', 'RUNNING');--> statement-breakpoint
CREATE INDEX "wait_condition_step_execution_id_index" ON "wait_condition" USING btree ("step_execution_id");--> statement-breakpoint
CREATE INDEX "audit_log_project_id_at_index" ON "audit_log" USING btree ("project_id","at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_log_actor_id_at_index" ON "audit_log" USING btree ("actor_id","at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idempotency_record_expires_at_index" ON "idempotency_record" USING btree ("expires_at");