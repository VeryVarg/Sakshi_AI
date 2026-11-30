import { parseArgs } from 'node:util';

const usage = `Usage from the project root:
  node --env-file=.env apps/api/scripts/deploy-sarvam-inbound.mjs \\
    --org-id ORG_ID --workspace-id WORKSPACE_ID \\
    --phone-number +91XXXXXXXXXX --connection-id CONNECTION_ID \\
    --agent-id AGENT_ID --agent-version VERSION

Use --check with the organization, workspace, and phone number to inspect
existing inbound routing. Set SARVAM_VOICE_AGENTS_API_KEY in the environment.`;

function requireOption(value, name) {
  if (!value?.trim()) throw new Error(`Missing ${name}. Use --help for usage.`);
  return value.trim();
}

function normalizePhone(value) {
  const compact = value.replace(/[\s()-]/g, '');
  return /^0\d{10}$/.test(compact) ? `+91${compact.slice(1)}` : compact;
}

async function requestDeployment(url, apiKey, payload) {
  const headers = { Accept: 'application/json', 'X-API-Key': apiKey };
  const options = {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  };
  if (payload) {
    options.method = 'POST';
    options.body = JSON.stringify(payload);
    headers['Content-Type'] = 'application/json';
  }

  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    const reason = error.cause?.code ?? error.name;
    const retryHint = payload ? ' Run with --check before retrying.' : '';
    throw new Error(`Sarvam API request failed (${reason}).${retryHint}`);
  }
  if (!response.ok) {
    const action = payload ? 'create deployment' : 'list deployments';
    const requestId = response.headers.get('x-request-id');
    const trace = requestId ? ` Request ID ${requestId}.` : '';
    throw new Error(
      `Sarvam could not ${action} (HTTP ${response.status}).${trace}`,
    );
  }
  return response.json();
}

async function findInboundDeployment(endpoint, apiKey, phoneNumber) {
  const url = new URL(endpoint);
  url.searchParams.set('limit', '100');
  let offset = 0;

  while (true) {
    url.searchParams.set('offset', String(offset));
    const page = await requestDeployment(url, apiKey);
    if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total)) {
      throw new Error('Sarvam returned an unexpected deployment list.');
    }

    const existing = page.items.find(
      (deployment) =>
        ['inbound', 'inbound_outbound'].includes(
          deployment.channel_direction,
        ) &&
        deployment.phone_numbers?.some(
          (number) => normalizePhone(number) === phoneNumber,
        ),
    );
    if (existing) return existing;

    offset += page.items.length;
    if (offset >= page.total) return undefined;
    if (page.items.length === 0)
      throw new Error('Sarvam returned an incomplete deployment list.');
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'org-id': { type: 'string' },
      'workspace-id': { type: 'string' },
      'connection-id': { type: 'string' },
      'phone-number': { type: 'string' },
      'agent-id': { type: 'string' },
      'agent-version': { type: 'string' },
      name: { type: 'string', default: 'Sakshi Inbound' },
      check: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }

  const apiKey = requireOption(
    process.env.SARVAM_VOICE_AGENTS_API_KEY,
    'SARVAM_VOICE_AGENTS_API_KEY',
  );
  const orgId = requireOption(values['org-id'], '--org-id');
  const workspaceId = requireOption(values['workspace-id'], '--workspace-id');
  const phoneNumber = normalizePhone(
    requireOption(values['phone-number'], '--phone-number'),
  );
  if (!/^\+91\d{10}$/.test(phoneNumber)) {
    throw new Error('Provide an Indian Exophone with a +91 or 0 prefix.');
  }

  const endpoint = `https://apps.sarvam.ai/api/app-authoring/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/deployments`;
  const existing = await findInboundDeployment(endpoint, apiKey, phoneNumber);
  if (values.check) {
    console.log(
      existing
        ? `Inbound deployment ${existing.deployment_id} is ${existing.status} (agent ${existing.app_id}, version ${existing.app_version}).`
        : `No inbound deployment found for ${phoneNumber}.`,
    );
    return;
  }

  const agentId = requireOption(values['agent-id'], '--agent-id');
  const version = requireOption(values['agent-version'], '--agent-version');
  const agentVersion = Number(version);
  if (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(agentVersion)) {
    throw new Error(
      '--agent-version must be a positive, committed version number.',
    );
  }
  const connectionId = requireOption(
    values['connection-id'],
    '--connection-id',
  );
  if (existing) {
    if (
      existing.status === 'active' &&
      existing.app_id === agentId &&
      existing.app_version === agentVersion
    ) {
      console.log(
        `Inbound deployment ${existing.deployment_id} is already active for this agent and version.`,
      );
      return;
    }
    throw new Error(
      `This number already has inbound deployment ${existing.deployment_id} (${existing.status}).`,
    );
  }

  const deployment = await requestDeployment(endpoint, apiKey, {
    name: values.name,
    app_id: agentId,
    app_version: agentVersion,
    connection_configs: [
      { connection_id: connectionId, phone_numbers: [phoneNumber] },
    ],
  });
  const routesNumber = deployment?.connection_configs?.some(
    (config) =>
      config.connection_id === connectionId &&
      config.phone_numbers?.some(
        (number) => normalizePhone(number) === phoneNumber,
      ),
  );
  if (
    !deployment?.deployment_id ||
    deployment.status !== 'active' ||
    deployment.app_id !== agentId ||
    deployment.app_version !== agentVersion ||
    !routesNumber
  ) {
    throw new Error(
      'Sarvam did not confirm the expected active route. Run with --check to inspect it.',
    );
  }
  console.log(
    `Inbound deployment ${deployment.deployment_id} is active for ${phoneNumber}.`,
  );
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
