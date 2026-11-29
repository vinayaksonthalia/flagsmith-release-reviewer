"""Standalone disposable fixture seed for Flagsmith 2.295.2 release-review repro."""
import json

from api_keys.models import MasterAPIKey
from core.constants import STRING
from environments.identities.models import Identity
from environments.identities.traits.models import Trait
from environments.models import Environment
from features.feature_types import MULTIVARIATE
from features.models import Feature, FeatureState
from features.multivariate.models import MultivariateFeatureOption
from organisations.models import Organisation
from projects.models import Project
from segments.models import Condition, Segment, SegmentRule

org = Organisation.objects.create(name="Release Review Repro")
project = Project.objects.create(name="Checkout Lab", organisation=org)
qa = Environment.objects.create(
    name="QA",
    project=project,
    use_identity_composite_key_for_hashing=True,
    use_identity_overrides_in_local_eval=True,
)
prod = Environment.objects.create(
    name="Production",
    project=project,
    use_identity_composite_key_for_hashing=True,
    use_identity_overrides_in_local_eval=True,
)

feature = Feature.objects.create(
    name="checkout_v2",
    project=project,
    type=MULTIVARIATE,
    initial_value="control",
    default_enabled=False,
)
express = MultivariateFeatureOption.objects.create(
    feature=feature, key="express", string_value="express", default_percentage_allocation=0,
)
fast = MultivariateFeatureOption.objects.create(
    feature=feature, key="fast", string_value="fast", default_percentage_allocation=0,
)

def make_segment(name, prop, value):
    seg = Segment.objects.create(
        name=name,
        project=project,
        rules_data=[{
            "type": "ALL",
            "conditions": [{"operator": "EQUAL", "property": prop, "value": value, "description": None}],
            "rules": [],
        }],
    )
    rule = SegmentRule.objects.create(segment=seg, type="ALL")
    Condition.objects.create(rule=rule, operator="EQUAL", property=prop, value=value)
    return seg.id

segments = {
    "holdback": make_segment("Holdback", "holdback", "yes"),
    "pilot": make_segment("Pilot", "pilot", "yes"),
    "split50": make_segment("Split50", "split", "yes"),
}

vip_identity = Identity.objects.create(identifier="vip_override", environment=prod)
vip_fs = FeatureState.objects.create(feature=feature, environment=prod, identity=vip_identity, enabled=True)
vip_fs.feature_state_value.set_value("vip", "string")
vip_fs.feature_state_value.save()

for i in range(1, 13):
    ident = Identity.objects.create(identifier=f"split_user_{i}", environment=prod)
    Trait.objects.create(identity=ident, trait_key="split", value_type=STRING, string_value="yes")

_, admin_key = MasterAPIKey.objects.create_key(name="Repro Admin", organisation=org)

print(
    "REPRO_FIXTURE "
    + json.dumps({
        "orgId": org.id,
        "projectId": project.id,
        "qa": qa.api_key,
        "prod": prod.api_key,
        "admin": admin_key,
        "featureId": feature.id,
        "variants": {"express": express.id, "fast": fast.id},
        "segments": segments,
    })
)
