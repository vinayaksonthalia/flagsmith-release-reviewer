# Promote selected Flagsmith segment overrides

Match project, feature and target environment before planning. Copy only the allowlisted source override rows. Send a single PATCH containing each selected segment ID, priority, enabled state, typed value and variant weights. Leave the default and every other row outside the payload. Refuse a priority collision or uncertain overlap. Run readback and the protected identity probe after apply.

Bind approval to the reviewed snapshots. If the pre-apply destination differs, hold before any write and request new approval. If Change Requests is enabled, hand off to the native approval flow. A client reread does not lock the target.

For rollback, compare each affected row with its expected post-apply value. If an affected row changed, or an untouched row took a priority the inverse needs, hold without writing. Restore previously existing affected rows with a scoped PATCH. Remove each row created by the promotion with the dedicated DELETE endpoint. Preserve current unrelated edits. Check readback between operations, and report partial progress if a later step fails. Separate writes have no shared transaction.
