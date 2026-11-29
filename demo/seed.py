# Executed only inside the disposable demo container.
import json

from api_keys.models import MasterAPIKey
from environments.models import Environment
from features.models import Feature
from organisations.models import Organisation
from projects.models import Project

org = Organisation.objects.create(name="Replay fixture")
project = Project.objects.create(name="Checkout demo", organisation=org)
primary = Environment.objects.create(name="Replay A", project=project)
other = Environment.objects.create(name="Replay B", project=project)
feature = Feature.objects.create(
    name="checkout_copy", project=project, initial_value="classic", default_enabled=True
)
_, admin_key = MasterAPIKey.objects.create_key(name="Fixture controller", organisation=org)
print("REPLAY_FIXTURE " + json.dumps({
    "sdkKey": primary.api_key, "otherSdkKey": other.api_key,
    "adminKey": admin_key, "featureId": feature.id,
}))
