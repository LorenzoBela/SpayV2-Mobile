const fs = require('node:fs/promises');
const path = require('node:path');
const {
  AndroidConfig,
  withAndroidColors,
  withAndroidColorsNight,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withMainApplication,
  withStringsXml,
} = require('expo/config-plugins');

const widgetPackage = 'com.cerberuzz91141.mobile';
const widgetProviders = [
  ['ClientCountdown', 'client_countdown', 'Billing Cycle Countdown'],
  ['CreditLimit', 'credit_limit', 'Credit Limit Info'],
  ['NootAi', 'noot_ai', 'Noot AI Assistant'],
  ['ClientTransactions', 'client_transactions', 'Recent Transactions'],
  ['ClientHealth', 'client_health', 'Credit Health Score'],
  ['ClientUpcoming', 'client_upcoming', 'Upcoming Payments'],
  ['ClientInbox', 'client_inbox', 'Inbox Messages'],
  ['AdminCountdown', 'admin_countdown', 'Admin Billing Countdown'],
  ['AdminExposure', 'admin_exposure', 'Admin Exposure Stats'],
  ['AdminReminders', 'admin_reminders', 'Admin Payment Reminders'],
  ['AdminStats', 'admin_stats', 'Admin Overview Stats'],
  ['AdminAudit', 'admin_audit', 'Admin Audit Logs'],
];

function replaceComponents(existing = [], components) {
  const names = new Set(components.flatMap(({ $ }) => [
    $['android:name'],
    $['android:name'].replace(widgetPackage, ''),
  ]));
  return [...existing.filter(({ $ }) => !names.has($['android:name'])), ...components];
}

function removeLegacyColors(mod) {
  const resources = mod.modResults.resources;
  if (resources?.color) {
    resources.color = resources.color.filter(({ $ }) => !$.name.startsWith('widget_'));
  }
  return mod;
}

module.exports = function withSpayWidgets(config) {
  config = withAndroidManifest(config, (mod) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    app.receiver = replaceComponents(app.receiver, widgetProviders.map(([provider, resource]) => ({
      $: {
        'android:name': `${widgetPackage}.${provider}WidgetProvider`,
        'android:exported': 'true',
        'android:label': `@string/widget_${resource}_label`,
      },
      'intent-filter': [{ action: [{ $: { 'android:name': 'android.appwidget.action.APPWIDGET_UPDATE' } }] }],
      'meta-data': [{ $: {
        'android:name': 'android.appwidget.provider',
        'android:resource': `@xml/widget_info_${resource}`,
      } }],
    })));
    app.receiver = replaceComponents(app.receiver, [{ $: {
      'android:name': `${widgetPackage}.WidgetRefreshReceiver`, 'android:exported': 'false',
    } }]);
    app.service = replaceComponents(app.service, [{ $: {
      'android:name': `${widgetPackage}.SpayListWidgetService`,
      'android:permission': 'android.permission.BIND_REMOTEVIEWS',
      'android:exported': 'false',
    } }]);
    return mod;
  });

  config = withStringsXml(config, (mod) => {
    const labels = widgetProviders.map(([, resource, label]) => ({ $: { name: `widget_${resource}_label` }, _: label }));
    mod.modResults = AndroidConfig.Strings.setStringItem(labels, mod.modResults);
    return mod;
  });

  config = withMainApplication(config, (mod) => {
    const file = mod.modResults;
    const registration = 'add(SpayWidgetPackage())';
    if (/^\s*add\(SpayWidgetPackage\(\)\)/m.test(file.contents)) return mod;

    const packageList = /^(\s*PackageList\(this\)\.packages\.apply\s*\{)[ \t]*$/m;
    if (file.language !== 'kt' || !packageList.test(file.contents)) {
      throw new Error('withSpayWidgets could not find the Kotlin package list in MainApplication.');
    }
    file.contents = file.contents.replace(packageList, `$1\n          ${registration}`);
    return mod;
  });

  // An existing generated project may still contain these definitions in Expo's colors.xml.
  config = withAndroidColors(config, removeLegacyColors);
  config = withAndroidColorsNight(config, removeLegacyColors);

  config = withAppBuildGradle(config, (mod) => {
    // Notifee already ships this version. Expose it on the app's compile classpath.
    const dependency = 'implementation("androidx.work:work-runtime:2.8.0")';
    if (!mod.modResults.contents.includes(dependency)) {
      const dependencies = /^dependencies\s*\{/m;
      if (!dependencies.test(mod.modResults.contents)) throw new Error('withSpayWidgets could not find Android app dependencies.');
      mod.modResults.contents = mod.modResults.contents.replace(dependencies, `$&\n    ${dependency}`);
    }
    return mod;
  });

  return withDangerousMod(config, ['android', async (mod) => {
    const source = path.join(mod.modRequest.projectRoot, 'widgets');
    const main = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main');
    const kotlin = path.join(main, 'java', ...widgetPackage.split('.'));
    for (const dir of await fs.readdir(source, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const destination = dir.name === 'kotlin' ? kotlin : path.join(main, 'res', dir.name);
      await fs.cp(path.join(source, dir.name), destination, { recursive: true });
    }
    const flags = await fs.readFile(path.join(source, 'values', 'widget_flags.xml'), 'utf8');
    if (isLegacyRetired(flags)) {
      const xml = path.join(main, 'res', 'xml');
      for (const [, resource] of widgetProviders) {
        const file = path.join(xml, `widget_info_${resource}.xml`);
        await fs.writeFile(file, hideFromPicker(await fs.readFile(file, 'utf8')));
      }
    }
    return mod;
  }]);
};

// W3.9: one flag in widgets/values/widget_flags.xml drives both the Replaced card (Kotlin)
// and hiding the old widgets from the picker on API 31+.
function isLegacyRetired(flagsXml) {
  return /<bool name="widget_legacy_retired">\s*true\s*<\/bool>/.test(flagsXml);
}

function hideFromPicker(infoXml) {
  if (infoXml.includes('hide_from_picker')) return infoXml;
  if (/android:widgetFeatures="/.test(infoXml)) {
    return infoXml.replace(/android:widgetFeatures="([^"]*)"/, 'android:widgetFeatures="$1|hide_from_picker"');
  }
  return infoXml.replace(/\s*\/>\s*$/, '\n    android:widgetFeatures="hide_from_picker" />\n');
}

module.exports.isLegacyRetired = isLegacyRetired;
module.exports.hideFromPicker = hideFromPicker;
