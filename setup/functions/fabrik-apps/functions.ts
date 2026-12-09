// The fabrik database functions run_function runs, each as read or change. They are the functions the skills this
// connector serves name, less the two that carry a shared login's password, which stay on the Login card's own tools.
// A read is a stable function, which changes nothing, or one volatile only so it can log a refusal; a change saves, links,
// moves or deletes. The plugin's skills test
// checks that every function a served skill names is here, and the stand-in checks each one against the schema.
// A new function a served skill starts to name is a new entry here.

/** What a function does: read changes nothing, change does. */
export type FunctionKind = "read" | "change";

/** Each function run_function runs, by name. */
export const FUNCTIONS: Readonly<Record<string, FunctionKind>> = Object.freeze({
  fabrik_find_actors: "read",
  fabrik_find_by_source: "read",
  fabrik_find_logins: "read",
  fabrik_find_people: "read",
  fabrik_find_unowned: "read",
  fabrik_get_access_templates: "read",
  fabrik_get_actor: "read",
  fabrik_get_assigned: "read",
  fabrik_get_audit: "read",
  fabrik_get_authorisations: "read",
  fabrik_get_file_parts: "read",
  fabrik_get_graph_reader: "read",
  fabrik_get_history: "read",
  fabrik_get_progress: "read",
  fabrik_get_record: "read",
  fabrik_get_sign_ins: "read",
  fabrik_get_unextracted: "read",
  fabrik_preview_deletion: "read",
  fabrik_preview_move: "read",
  fabrik_show_record: "read",
  fabrik_waiting_embedding: "read",
  fabrik_waiting_jobs: "read",
  // Where each kind of the business's own work stands: what waits, what was done in the last hour and who does it now.
  fabrik_work_status: "read",
  // What the business's database holds and what still waits, in the scopes the person reads, in one read.
  fabrik_database_summary: "read",
  fabrik_find_entities: "read",
  fabrik_get_entity: "read",
  fabrik_get_same_as: "read",
  fabrik_changed_sources: "read",
  fabrik_list_sources: "read",
  fabrik_query_scope: "read",
  fabrik_source_report: "read",
  fabrik_waiting_items: "read",
  fabrik_get_new_items: "read",
  fabrik_attachment_folder: "read",
  // The project's brand, fabrik or beagle.
  fabrik_brand: "read",

  fabrik_add_blocker: "change",
  // An administrator's change of the project's brand.
  fabrik_set_brand: "change",
  fabrik_add_source_job: "change",
  fabrik_confirm_match: "change",
  fabrik_map_dictionary: "change",
  fabrik_map_relation_type: "change",
  fabrik_map_term: "change",
  fabrik_save_matches: "change",
  fabrik_set_source_hosted: "change",
  fabrik_clear_change: "change",
  fabrik_queue_due_pulls: "change",
  fabrik_mark_notified: "change",
  fabrik_save_triage: "change",
  fabrik_add_deliverable: "change",
  fabrik_add_extraction: "change",
  fabrik_add_record: "change",
  fabrik_add_scope: "change",
  fabrik_apply_access_template: "change",
  fabrik_approve_change: "change",
  fabrik_assign: "change",
  fabrik_change_record: "change",
  fabrik_claim_embedding: "change",
  fabrik_claim_job: "change",
  fabrik_clear_blocker: "change",
  fabrik_delete_record: "change",
  fabrik_delete_scope: "change",
  fabrik_finish_job: "change",
  fabrik_release_job: "change",
  fabrik_dismiss_jobs: "change",
  fabrik_grant_permission: "change",
  fabrik_hand_on_scope: "change",
  fabrik_link: "change",
  fabrik_link_many: "change",
  fabrik_make_sessions_ordinary: "change",
  fabrik_move_records: "change",
  fabrik_record_embedding: "change",
  fabrik_rename_scope: "change",
  fabrik_revoke_authorisation: "change",
  fabrik_save_access_template: "change",
  fabrik_save_dictionary: "change",
  fabrik_save_extraction: "change",
  fabrik_save_version: "change",
  fabrik_set_owner: "change",
  fabrik_set_state: "change",
  fabrik_unlink: "change",
});

/** The functions of one kind, in order. */
export const functionsOf = (kind: FunctionKind) => Object.keys(FUNCTIONS).filter((name) => FUNCTIONS[name] === kind);
