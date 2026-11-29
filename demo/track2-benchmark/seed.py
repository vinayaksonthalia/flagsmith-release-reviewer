"""Disposable Flagsmith 2.295.2 seed for the 8-case Track 2 benchmark."""
import json

from api_keys.models import MasterAPIKey
from environments.models import Environment
from features.feature_types import MULTIVARIATE, STANDARD
from features.models import Feature
from features.multivariate.models import MultivariateFeatureOption
from organisations.models import Organisation
from projects.models import Project
from segments.models import Condition, Segment, SegmentRule

org = Organisation.objects.create(name="Track2 Benchmark Org")
project = Project.objects.create(name="Track2 Benchmark Lab", organisation=org)

prod = Environment.objects.create(
    name="Production",
    project=project,
    use_identity_composite_key_for_hashing=True,
    use_identity_overrides_in_local_eval=True,
    allow_client_traits=True,
)
prod_cr = Environment.objects.create(
    name="Production_CR",
    project=project,
    use_identity_composite_key_for_hashing=True,
    use_identity_overrides_in_local_eval=True,
    allow_client_traits=True,
    minimum_change_request_approvals=1,
)


def attach_rule(segment, spec, parent=None):
    rule = SegmentRule.objects.create(
        segment=segment if parent is None else None,
        rule=parent,
        type=spec["type"],
    )
    for cond in spec.get("conditions", []):
        Condition.objects.create(
            rule=rule,
            operator=cond["operator"],
            property=cond["property"],
            value=cond["value"],
        )
    for child in spec.get("rules", []):
        attach_rule(segment, child, parent=rule)


def make_segment(name, rule_spec):
    rules_data = [
        {
            "type": rule_spec["type"],
            "conditions": [
                {
                    "operator": c["operator"],
                    "property": c["property"],
                    "value": c["value"],
                    "description": None,
                }
                for c in rule_spec.get("conditions", [])
            ],
            "rules": [
                {
                    "type": r["type"],
                    "conditions": [
                        {
                            "operator": c["operator"],
                            "property": c["property"],
                            "value": c["value"],
                            "description": None,
                        }
                        for c in r.get("conditions", [])
                    ],
                    "rules": r.get("rules", []),
                }
                for r in rule_spec.get("rules", [])
            ],
        }
    ]
    seg = Segment.objects.create(name=name, project=project, rules_data=rules_data)
    attach_rule(seg, rule_spec)
    return seg.id


def eq_rule(prop, value):
    return {"type": "ALL", "conditions": [{"operator": "EQUAL", "property": prop, "value": value}], "rules": []}


segments = {
    "vip_early": make_segment("vip_early", eq_rule("tier", "vip")),
    "compliance_holdback": make_segment("compliance_holdback", eq_rule("compliance_hold", "yes")),
    "general_beta": make_segment("general_beta", eq_rule("beta", "yes")),
    "pilot_cohort": make_segment("pilot_cohort", eq_rule("pilot", "yes")),
    "safety_freeze": make_segment("safety_freeze", eq_rule("frozen", "yes")),
    "enterprise_eligible": make_segment(
        "enterprise_eligible",
        {
            "type": "ALL",
            "conditions": [{"operator": "EQUAL", "property": "plan", "value": "enterprise"}],
            "rules": [
                {
                    "type": "ANY",
                    "conditions": [
                        {"operator": "EQUAL", "property": "region", "value": "us"},
                        {"operator": "EQUAL", "property": "region", "value": "eu"},
                    ],
                    "rules": [],
                },
                {
                    "type": "NONE",
                    "conditions": [{"operator": "EQUAL", "property": "sandbox", "value": "true"}],
                    "rules": [],
                },
            ],
        },
    ),
    "canary_off": make_segment("canary_off", eq_rule("canary_kill", "yes")),
    "paid_hybrid_100": make_segment("paid_hybrid_100", eq_rule("tier", "paid")),
    "beta_ranker": make_segment("beta_ranker", eq_rule("beta", "yes")),
    "legacy_pin": make_segment("legacy_pin", eq_rule("account_age", "legacy")),
    "enterprise_std": make_segment("enterprise_std", eq_rule("tier", "enterprise")),
    "rollout_wave1": make_segment("rollout_wave1", eq_rule("wave", "1")),
    "fast_track_clean": make_segment(
        "fast_track_clean",
        {
            "type": "ALL",
            "conditions": [{"operator": "EQUAL", "property": "fast_track", "value": "yes"}],
            "rules": [
                {
                    "type": "NONE",
                    "conditions": [{"operator": "EQUAL", "property": "compliance_hold", "value": "yes"}],
                    "rules": [],
                }
            ],
        },
    ),
    "disabled_shield": make_segment("disabled_shield", eq_rule("shield", "yes")),
    "cohort_a": make_segment("cohort_a", eq_rule("cohort", "a")),
    "cohort_b": make_segment("cohort_b", eq_rule("cohort", "b")),
    "distractor_mobile_ios": make_segment("distractor_mobile_ios", eq_rule("platform", "ios")),
    "distractor_internal_qa": make_segment("distractor_internal_qa", eq_rule("qa_staff", "true")),
}


def make_std_feature(name, initial_value, default_enabled=False):
    return Feature.objects.create(
        name=name,
        project=project,
        type=STANDARD,
        initial_value=initial_value,
        default_enabled=default_enabled,
    ).id


def make_mv_feature(name, initial_value, option_names):
    feat = Feature.objects.create(
        name=name,
        project=project,
        type=MULTIVARIATE,
        initial_value=initial_value,
        default_enabled=False,
    )
    opts = {}
    for opt in option_names:
        row = MultivariateFeatureOption.objects.create(
            feature=feat,
            key=opt,
            string_value=opt,
            default_percentage_allocation=0,
        )
        opts[opt] = row.id
    return {"id": feat.id, "options": opts}


features = {
    "c1_checkout_flow": make_std_feature("checkout_flow_v3", "classic"),
    "c2_pricing_matrix": make_std_feature("pricing_matrix_v2", "legacy"),
    "c3_search_ranker": make_mv_feature("search_ranker_mv", "bm25", ["neural", "hybrid"]),
    "c4_billing_portal": make_std_feature("billing_portal_v2", "v1"),
    "c5_instant_refund": make_std_feature("instant_refund_v2", "off"),
    "c6_onboarding_guide": make_std_feature("onboarding_guide_v3", "classic"),
    "c7_checkout_ab": make_mv_feature("checkout_ab_weighted", "control", ["opt_a", "opt_b"]),
    "c8_checkout_cr": make_std_feature("checkout_cr_gated", "classic"),
}

_, admin_key = MasterAPIKey.objects.create_key(name="Track2 Benchmark Admin", organisation=org)

print(
    "TRACK2_FIXTURE "
    + json.dumps(
        {
            "orgId": org.id,
            "projectId": project.id,
            "prod": {"id": prod.id, "key": prod.api_key},
            "prodCr": {"id": prod_cr.id, "key": prod_cr.api_key},
            "admin": admin_key,
            "segments": segments,
            "features": features,
        }
    )
)
