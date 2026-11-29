"""Evaluate a constrained override change with the pinned Flagsmith SDK and engine."""
import copy
import json
import re
import sys

from flag_engine.segments.evaluator import get_enriched_context, get_evaluation_result
from flagsmith.mappers import (
    map_context_and_identity_data_to_context,
    map_environment_document_to_context,
)


def require(test, reason):
    if not test:
        raise ValueError(reason)


def typed(value):
    if value is None:
        return None
    match value["type"]:
        case "string":
            return value["value"]
        case "integer":
            return int(value["value"])
        case "boolean":
            require(value["value"] in ("true", "false"), "unsupported-value")
            return value["value"] == "true"
        case _:
            raise ValueError("unsupported-value")


def weights(items):
    return sorted((item["id"], item["weight"]) for item in items)


def document_weights(state):
    return sorted((item["multivariate_feature_option"]["id"], item["percentage_allocation"])
                  for item in state["multivariate_feature_state_values"])


def same_state(state, wire):
    value = typed(wire["value"])
    return (state["enabled"] == wire["enabled"]
            and type(state["feature_state_value"]) is type(value)
            and state["feature_state_value"] == value
            and document_weights(state) == weights(wire["variants"]))


def ordinary_rule(rule):
    conditions = rule["conditions"]
    nested = rule["rules"]
    return (rule["type"] in ("ALL", "ANY", "NONE") and bool(conditions or nested)
            and all(condition["operator"] == "EQUAL"
                    and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}", condition["property_"])
                    for condition in conditions)
            and all(ordinary_rule(child) for child in nested))


def compute(payload):
    doc = payload["doc"]
    before = payload["before"]
    feature_id = payload["featureId"]
    name = payload["flag"]
    identities = payload["identities"]
    patch = payload["patch"]
    require(doc["project"]["id"] == payload["projectId"] and doc["id"] == payload["environmentId"],
            "document-target-mismatch")
    require(feature_id not in doc["project"]["server_key_only_feature_ids"]
            and not doc["project"]["hide_disabled_flags"] and not doc["hide_disabled_flags"],
            "unsupported-visibility")
    default, = [row for row in doc["feature_states"] if row["feature"]["id"] == feature_id]
    require(default["feature"]["name"] == name and default["feature"]["type"] in ("STANDARD", "MULTIVARIATE"),
            "unsupported-feature")
    require(same_state(default, before["environment_default"]), "document-default-disagrees")
    segments = {item["id"]: item for item in doc["project"]["segments"]}
    actual = {}
    for seg_id, segment in segments.items():
        for index, row in enumerate(segment["feature_states"]):
            if row["feature"]["id"] == feature_id:
                require(seg_id not in actual, "duplicate-document-override")
                actual[seg_id] = (index, row)
    wire_rows = {row["segment"]["id"]: row for row in before["segment_overrides"]}
    require(actual.keys() == wire_rows.keys(), "document-overrides-disagree")
    for seg_id, (_, state) in actual.items():
        wire = wire_rows[seg_id]
        require(state["feature_segment"]["priority"] == wire["priority"] and same_state(state, wire),
                "document-override-disagrees")

    for seg_id in actual.keys() | {change["segment"]["id"] for change in patch}:
        require(seg_id in segments, "segment-not-in-document")
        rules = segments[seg_id]["rules"]
        require(bool(rules) and all(ordinary_rule(rule) for rule in rules), "unsupported-segment-rules")
    projected = copy.deepcopy(doc)
    projected_segments = {item["id"]: item for item in projected["project"]["segments"]}
    option_ids = [variant_id for variant_id, _ in document_weights(default)]
    require(bool(option_ids) == (default["feature"]["type"] == "MULTIVARIATE"),
            "unsupported-variant-change")
    used_priorities = {seg_id: row["priority"] for seg_id, row in wire_rows.items()}
    for item in patch:
        seg_id = item["segment"]["id"]
        require(seg_id in segments, "segment-not-in-document")
        require(sorted(v["id"] for v in item["variants"]) == option_ids
                and all(v["weight"] == 0 for v in item["variants"]), "unsupported-variant-change")
        used_priorities[seg_id] = item["priority"]
        index, prev = actual.get(seg_id, (None, None))
        # The unpublished override has no database ID. All its allocations are zero,
        # so no identity-level allocation depends on this placeholder.
        state = copy.deepcopy(prev if prev is not None else default)
        state["enabled"] = item["enabled"]
        state["feature_state_value"] = typed(item["value"])
        state["feature_segment"] = {"priority": item["priority"]}
        state["multivariate_feature_state_values"] = copy.deepcopy(default["multivariate_feature_state_values"])
        for variant in state["multivariate_feature_state_values"]:
            variant["percentage_allocation"] = 0
        if index is None:
            state["django_id"] = -seg_id
            state.pop("featurestate_uuid", None)
            projected_segments[seg_id]["feature_states"].append(state)
        else:
            projected_segments[seg_id]["feature_states"][index] = state
    require(len(set(used_priorities.values())) == len(used_priorities), "priority-collision")

    def outcomes(document):
        context = map_environment_document_to_context(document)
        result = []
        for identity in identities:
            ctx = map_context_and_identity_data_to_context(context, identity["id"], identity["traits"])
            flags = get_evaluation_result(get_enriched_context(ctx))["flags"]
            item = flags[name]
            result.append({"enabled": item["enabled"], "value": item["value"]})
        return result

    return {"before": outcomes(doc), "projected": outcomes(projected)}


if __name__ == "__main__":
    try:
        print(json.dumps(compute(json.load(sys.stdin)), allow_nan=False))
    except (ValueError, KeyError, TypeError, AttributeError, IndexError) as error:
        known = str(error)
        if known not in {
            "document-target-mismatch", "unsupported-visibility", "unsupported-feature",
            "document-default-disagrees", "duplicate-document-override", "document-overrides-disagree",
            "document-override-disagrees", "segment-not-in-document", "unsupported-variant-change",
            "priority-collision", "unsupported-value", "unsupported-segment-rules",
        }:
            known = "unsupported-document"
        print(json.dumps({"unsupported": known}))
