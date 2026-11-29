"""Offline release-review & parity evaluator for Flagsmith environment documents."""
import copy
import json
import sys

from flag_engine.segments.evaluator import get_enriched_context, get_evaluation_result
from flagsmith.mappers import (
    map_context_and_identity_data_to_context,
    map_environment_document_to_context,
)


def _variant_lookup(doc, feature_name):
    by_id = {}
    for fs in doc.get("feature_states", []):
        if fs["feature"]["name"] == feature_name:
            for mv in fs.get("multivariate_feature_state_values", []):
                opt = mv["multivariate_feature_option"]
                by_id[opt["id"]] = opt
    return by_id


def overlay_patch_in_memory(doc, feature_name, patch):
    """Apply an api/__future__ PATCH payload onto a deep copy of prod_doc.json in memory."""
    sim = copy.deepcopy(doc)
    feature_meta = next(
        fs["feature"] for fs in sim["feature_states"] if fs["feature"]["name"] == feature_name
    )
    variants_by_id = _variant_lookup(sim, feature_name)
    seg_by_id = {seg["id"]: seg for seg in sim.get("project", {}).get("segments", [])}

    unpredictable_splits = []
    next_default_priority = 0

    for item in patch.get("segment_overrides", []):
        seg_id = item["segment"]["id"]
        seg = seg_by_id.get(seg_id)
        if seg is None:
            raise ValueError(f"Unknown segment id {seg_id} in environment document")

        existing_idx = next(
            (i for i, fs in enumerate(seg.get("feature_states", [])) if fs["feature"]["name"] == feature_name),
            None,
        )
        is_new_override = existing_idx is None

        if "priority" in item and item["priority"] is not None:
            priority = item["priority"]
        elif existing_idx is not None and seg["feature_states"][existing_idx].get("feature_segment"):
            priority = seg["feature_states"][existing_idx]["feature_segment"]["priority"]
        else:
            # Mirrors api/features/future/services.py: PATCH (replace=False) defaults omitted priorities from 0.
            priority = next_default_priority
            next_default_priority += 1

        mv_values = []
        positive_weights = [v for v in item.get("variants", []) if v.get("weight", 0) > 0]
        if is_new_override and positive_weights:
            unpredictable_splits.append({
                "segment_id": seg_id,
                "segment_name": seg["name"],
                "reason": "mv_hashing_seed uses FeatureState.id assigned on DB insert",
            })

        for idx, v in enumerate(item.get("variants", []), start=1):
            opt = variants_by_id[v["id"]]
            mv_values.append({"id": idx, "multivariate_feature_option": opt, "percentage_allocation": v["weight"]})

        synthetic_fs = {
            "django_id": seg["feature_states"][existing_idx]["django_id"] if existing_idx is not None else 900000 + seg_id,
            "enabled": item.get("enabled", False),
            "feature": feature_meta,
            "feature_segment": {"priority": priority},
            "feature_state_value": (item.get("value") or {}).get("value"),
            "multivariate_feature_state_values": mv_values,
        }
        seg.setdefault("feature_states", [])
        if existing_idx is not None:
            seg["feature_states"][existing_idx] = synthetic_fs
        else:
            seg["feature_states"].append(synthetic_fs)

    return sim, unpredictable_splits


def eval_identity(doc, feature_name, identifier, traits=None, raw_key=False):
    ctx = map_environment_document_to_context(doc)
    id_ctx = map_context_and_identity_data_to_context(ctx, identifier, traits or {})
    if raw_key:
        id_ctx["identity"]["key"] = identifier
    enriched = get_enriched_context(id_ctx)
    res = get_evaluation_result(enriched)
    flag = res["flags"][feature_name]
    return {
        "identifier": identifier,
        "hash_key_mode": "raw" if raw_key else "composite",
        "enabled": flag["enabled"],
        "value": flag["value"],
        "reason": flag["reason"],
    }


def review_patch(doc, feature_name, patch, protected_personas=None):
    if protected_personas is None:
        protected_personas = [
            {"identifier": "overlap_user", "traits": {"pilot": "yes", "holdback": "yes"}, "expected": {"enabled": False, "value": "holdback"}},
            {"identifier": "holdback_only", "traits": {"holdback": "yes"}, "expected": {"enabled": False, "value": "holdback"}},
            {"identifier": "vip_override", "traits": {}, "expected": {"enabled": True, "value": "vip"}},
        ]

    sim_doc, unpredictable_splits = overlay_patch_in_memory(doc, feature_name, patch)
    violations, predictions = [], {}
    for persona in ([{"identifier": "pilot_only", "traits": {"pilot": "yes"}, "expected": None}] + protected_personas):
        pred = eval_identity(sim_doc, feature_name, persona["identifier"], persona["traits"])
        predictions[persona["identifier"]] = pred
        exp = persona["expected"]
        if exp is not None and (pred["enabled"] != exp["enabled"] or pred["value"] != exp["value"]):
            violations.append({
                "persona": persona["identifier"],
                "expected": exp,
                "predicted": {"enabled": pred["enabled"], "value": pred["value"], "reason": pred["reason"]},
            })

    return {
        "approved": len(violations) == 0 and len(unpredictable_splits) == 0,
        "holdback_breach": len(violations) > 0,
        "violations": violations,
        "unpredictable_splits": unpredictable_splits,
        "predictions": predictions,
    }


def main():
    req = json.load(sys.stdin)
    mode, doc, feature = req["mode"], req["doc"], req.get("feature", "checkout_v2")
    if mode == "eval":
        rows = [
            eval_identity(doc, feature, item["identifier"], item.get("traits"), raw_key=bool(item.get("raw_key", False)))
            for item in req["identities"]
        ]
        print(json.dumps({"rows": rows}))
    elif mode == "review":
        print(json.dumps(review_patch(doc, feature, req["patch"])))
    else:
        raise ValueError(f"Unknown mode: {mode}")


if __name__ == "__main__":
    main()
