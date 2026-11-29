# Disposable fixtures for checking the two competing API contracts.
import json

from api_keys.models import MasterAPIKey
from environments.models import Environment
from features.models import Feature
from features.multivariate.models import MultivariateFeatureOption
from organisations.models import Organisation
from projects.models import Project
from segments.models import Condition, Segment, SegmentRule

org = Organisation.objects.create(name="Track 04 challenger fixtures")
project = Project.objects.create(name="Release lab", organisation=org)
source = Environment.objects.create(name="QA", project=project)
destination = Environment.objects.create(name="Candidate release", project=project)
feature = Feature.objects.create(name="checkout_promotion", project=project, initial_value="control")
rollout = Feature.objects.create(name="checkout_rollout", project=project)
variant = MultivariateFeatureOption.objects.create(
    feature=feature, key="express", string_value="express", default_percentage_allocation=0
)

def cohort(name, operator, property_, value):
    segment = Segment.objects.create(name=name, project=project, rules_data=[{
        "type": "ALL", "conditions": [{"operator": operator, "property": property_,
                                      "value": value, "description": None}], "rules": [],
    }])
    rule = SegmentRule.objects.create(segment=segment, type="ALL")
    Condition.objects.create(rule=rule, operator=operator, property=property_, value=value)
    return segment.id

segments = {
    "pilot": cohort("Pilot", "EQUAL", "pilot", "yes"),
    "new": cohort("New cohorts", "EQUAL", "new", "yes"),
    "protected": cohort("Protected", "EQUAL", "protected", "yes"),
    "existing": cohort("Existing", "EQUAL", "existing", "yes"),
    "percent": cohort("Twenty percent", "PERCENTAGE_SPLIT", "$.identity.key", "20"),
}
_, admin = MasterAPIKey.objects.create_key(name="Challenger controller", organisation=org)
print("CHALLENGER_FIXTURE " + json.dumps({
    "source": source.api_key, "destination": destination.api_key, "admin": admin,
    "feature": feature.id, "rollout": rollout.id, "variant": variant.id, "segments": segments,
}))
