import requestContext from '../src/utils/context.js';
import { captureOfficialDirectEntry, prepareOfficialDirectRequest, officialDirectSelectionOptions as initialSelectionOptions, officialDirectAttemptOptions, allowsOfficialDirectModel } from '../src/services/openai-official-direct.js';
const type = 'openaiResponses-custom';
const makeConfig = () => ({
  MODEL_PROVIDER: type,
  potluckApiKey: 'fixture-caller',
  potluckKeyData: {
    id: 'fixture-client',
    enabled: true,
    routingMode: 'pool'
  }
});
const candidate = {
  uuid: 'fixture-official',
  OPENAI_API_KEY: 'fixture-upstream',
  OPENAI_BASE_URL: 'https://api.openai.com/v1',
  isHealthy: true,
  supportedModels: ['old-model']
};
function officialDirectSelectionOptions(config, provider, model, node = candidate) {
  const initial = initialSelectionOptions(config, provider, model);
  return officialDirectAttemptOptions({providerStatus:{[provider]:[{config:node}]},globalConfig:{}},provider,model,initial) || initial;
}
test('explicit authenticated official Responses accepts an unlisted model', async () => requestContext.run({}, async () => {
  const config = makeConfig();
  captureOfficialDirectEntry(config, {
    header: type,
    path: null,
    normalizedPath: '/v1/responses'
  }, () => true);
  prepareOfficialDirectRequest(config, 'new-model', '/v1/responses', false);
  expect(allowsOfficialDirectModel(type, candidate, 'new-model', officialDirectSelectionOptions(config, type, 'new-model'), {})).toBe(true);
}));
test('third-party and forged body state never acquire official bypass', async () => requestContext.run({}, async () => {
  const config = makeConfig();
  config._officialDirect = true;
  prepareOfficialDirectRequest(config, 'new-model', '/v1/responses', false);
  expect(allowsOfficialDirectModel(type, candidate, 'new-model', {
    officialDirect: true
  }, {})).toBe(false);
  captureOfficialDirectEntry(config, {
    header: type,
    path: null,
    normalizedPath: '/v1/responses'
  }, () => true);
  prepareOfficialDirectRequest(config, 'new-model', '/v1/responses', false);
  expect(allowsOfficialDirectModel(type, {
    ...candidate,
    OPENAI_BASE_URL: 'https://api.openai.com.evil/v1'
  }, 'new-model', officialDirectSelectionOptions(config, type, 'new-model'), {})).toBe(false);
}));
test.each(['http://api.openai.com/v1', 'https://api.openai.com:444/v1', 'https://user@api.openai.com/v1', 'https://api.openai.com.evil/v1', 'https://api.openai.com/v1?key=x', 'https://api.openai.com/v1#x', 'https://api.openai.com/v1/../v1', 'https://api.openai.com//v1', 'https://api.openai.com/v1/responses', ' https://api.openai.com/v1', 'https://api.openai.com./v1', 'https://api.openai.com\\v1', 'https://api.openai.com/%76%31'])('rejects suspicious effective official URL %s', url => requestContext.run({}, () => {
  const config = makeConfig();
  captureOfficialDirectEntry(config, {
    header: type,
    normalizedPath: '/v1/responses'
  }, () => true);
  prepareOfficialDirectRequest(config, 'new-model', '/v1/responses');
  expect(allowsOfficialDirectModel(type, {
    ...candidate,
    OPENAI_BASE_URL: url
  }, 'new-model', officialDirectSelectionOptions(config, type, 'new-model'), {})).toBe(false);
}));
test.each([['openaiResponses-custom', undefined, true], ['openaiResponses-custom', '', true], ['openaiResponses-custom', 'https://api.openai.com/v1/', true], ['openai-custom', undefined, false], ['openai-custom', 'https://api.openai.com/v1/', true], ['openai-custom', 'https://api.openai.com:443/v1', true], ['openai-custom', 'HTTPS://API.OPENAI.COM/v1', true], ['openaiResponses-custom-variant', 'https://api.openai.com/v1', false]])('uses actual endpoint default semantics %s %s', (provider, url, allowed) => requestContext.run({}, () => {
  const config = {
    ...makeConfig(),
    MODEL_PROVIDER: provider
  };
  captureOfficialDirectEntry(config, {
    header: provider,
    normalizedPath: '/v1/responses'
  }, () => true);
  prepareOfficialDirectRequest(config, 'new-model', '/v1/responses');
  expect(allowsOfficialDirectModel(provider, {
    ...candidate,
    OPENAI_BASE_URL: url
  }, 'new-model', officialDirectSelectionOptions(config, provider, 'new-model', { ...candidate, OPENAI_BASE_URL: url }), {})).toBe(allowed);
}));
test.each([{
  header: null,
  path: null
}, {
  header: 'openaiResponses-custom',
  path: 'openai-custom'
}, {
  header: 'openai-codex-oauth'
}, {
  header: 'auto'
}])('only consistent original explicit sources qualify (%p)', source => requestContext.run({}, () => {
  const config = makeConfig();
  captureOfficialDirectEntry(config, {
    ...source,
    normalizedPath: '/v1/responses'
  }, () => true);
  prepareOfficialDirectRequest(config, 'new-model', '/v1/responses');
  expect(allowsOfficialDirectModel(type, candidate, 'new-model', officialDirectSelectionOptions(config, type, 'new-model'), {})).toBe(false);
}));
test.each(['isDisabled', 'isArchived', 'needsRefresh', 'quotaAvailable', 'notSupportedModels', 'scheduledRecoveryTime', 'openaiQuotaRecovery'])('bypass retains %s policy', field => requestContext.run({}, () => {
  const config = makeConfig();
  captureOfficialDirectEntry(config, {
    header: type,
    normalizedPath: '/v1/responses'
  }, () => true);
  prepareOfficialDirectRequest(config, 'new-model', '/v1/responses');
  const value = field === 'quotaAvailable' ? false : field === 'notSupportedModels' ? ['new-model'] : field === 'scheduledRecoveryTime' ? new Date(Date.now() + 60000).toISOString() : field === 'openaiQuotaRecovery' ? {
    phase: 'waiting'
  } : true;
  expect(allowsOfficialDirectModel(type, {
    ...candidate,
    [field]: value
  }, 'new-model', officialDirectSelectionOptions(config, type, 'new-model'), {})).toBe(false);
}));
test('unhealthy, effective address override, protocol/image and mutable authorization never qualify', () => requestContext.run({}, () => {
  const config = {
    ...makeConfig(),
    OPENAI_BASE_URL: 'https://compatible.invalid/v1'
  };
  captureOfficialDirectEntry(config, {
    header: type,
    normalizedPath: '/v1/responses'
  }, () => true);
  prepareOfficialDirectRequest(config, 'new-model', '/v1/responses');
  const options = officialDirectSelectionOptions(config, type, 'new-model');
  const inherited = {
    ...candidate
  };
  delete inherited.OPENAI_BASE_URL;
  expect(allowsOfficialDirectModel(type, inherited, 'new-model', options, {})).toBe(false);
  expect(allowsOfficialDirectModel(type, {
    ...candidate,
    isHealthy: false
  }, 'new-model', options, {})).toBe(false);
  config.potluckKeyData.routingMode = 'fixed';
  expect(allowsOfficialDirectModel(type, candidate, 'new-model', options, {})).toBe(false);
}));

test('review P2: candidate screening never clones unrelated configuration or all provider pools',()=>requestContext.run({},()=>{
 const config=makeConfig();let reads=0;Object.defineProperty(config,'unrelatedLargeConfig',{enumerable:true,get(){reads++;throw new Error('must not clone unrelated config');}});
 captureOfficialDirectEntry(config,{header:type,normalizedPath:'/v1/responses'},()=>true);prepareOfficialDirectRequest(config,'new-model','/v1/responses');
 const candidates=Array.from({length:160},(_,n)=>({...candidate,uuid:'fixture-'+n}));
 const initial=initialSelectionOptions(config,type,'new-model');
 const options=officialDirectAttemptOptions({providerStatus:{[type]:candidates.map(config=>({config}))},globalConfig:{}},type,'new-model',initial);
 for(const candidate of candidates)expect(allowsOfficialDirectModel(type,candidate,'new-model',options,{})).toBe(true);
 expect(reads).toBe(0);
}));
