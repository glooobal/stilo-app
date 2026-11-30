const { withXcodeProject } = require('expo/config-plugins');

// Build scripts that run node (JS bundle, React Native Firebase) fail with
// "Sandbox: node deny file-read-data" when user script sandboxing is on.
module.exports = function withScriptSandboxingDisabled(config) {
  return withXcodeProject(config, (config) => {
    const configurations = config.modResults.pbxXCBuildConfigurationSection();
    for (const [key, configuration] of Object.entries(configurations)) {
      if (key.endsWith('_comment') || !configuration.buildSettings) continue;
      configuration.buildSettings.ENABLE_USER_SCRIPT_SANDBOXING = 'NO';
    }
    return config;
  });
};