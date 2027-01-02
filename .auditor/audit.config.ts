import { defineAuditConfig } from '@francogp/auditor';

export default defineAuditConfig({
  name: 'Project',
  auditorVersion: '10.28.5-build.20270101-231858',
  paths: {
    enabled: true,
    srcRoots: ['src'],
    testRoots: ['tests'],
    scriptsRoots: ['scripts'],
    codeRoots: ['src', 'scripts'],
    toolingFiles: ['vite.plugins.ts'],
    includeTestsInCodeAudit: false,
    e2eRoots: ['tests/e2e'],
    integrationRoots: [],
    cliRoots: [],
    dataRoots: [],
    demoRoots: [],
    componentsRoots: ['src/client/components'],
    viewsRoots: [],
    storesRoots: ['src/client/stores'],
    composablesRoots: ['src/client/composables'],
    typesRoots: [],
    stylesRoots: ['src/client/styles'],
    logicRoots: [],
    loggerFiles: [],
    exemptFiles: [],
    ignoreGlobs: [],
    ignoredDirs: [],
    unignoreDirs: [],
    ignoredPatterns: []
  },
  accessibility: {
    enabled: true
  },
  agentPlugin: {
    enabled: true,
    gitSafetyHook: true,
    claudeCode: true,
    uiVerifyHook: true
  },
  gitIgnore: {
    enabled: true,
    extraRequiredEntries: []
  },
  coverage: {
    enabled: true,
    exemptGlobs: [
      {
        glob: 'public/robots.txt',
        reason: 'Static SEO asset served verbatim by Vite/production server for Lighthouse SEO 100'
      }
    ],
    acknowledgedDegradations: [
      {
        policy: 'scripts',
        glob: 'scripts/**',
        reason: 'Operational dev launcher script in scripts/dev.ts'
      }
    ]
  },
  bundle: {
    enabled: true,
    statsFile: 'scratch/bundle_stats.html',
    distDir: 'dist/assets',
    exemptChunkPrefixes: [],
    maxClientChunkWarnBytes: 1228800,
    maxClientChunkErrorBytes: 2048000,
    budgets: [],
    duplicateModuleThresholdBytes: 512000,
    topModulesLimit: 15
  },
  styles: {
    enabled: true,
    enforceScss: true,
    zLayersEnabled: true,
    lineHeightOverlapCheck: true,
    stylelint: {
      enabled: true,
      order: {
        enabled: true,
        enforceHasBlockPartitioning: true
      }
    }
  },
  environment: {
    enabled: true
  },
  dependencyVulnerabilities: {
    enabled: true,
    failOn: 'critical',
    allowList: [],
    includeDev: false
  },
  fallow: {
    enabled: true,
    entry: ['src/client/main.ts'],
    ignoreDependencies: ['@vue/test-utils'],
    ignoreExports: [
      {
        file: 'src/domain/plexFormatter.ts',
        exports: ['sanitizePlexSegment', 'formatEditionTag']
      },
      {
        file: 'src/server/services/preflight.ts',
        exports: ['computeProjectedDestination']
      }
    ],
    health: {
      maxCognitive: 20,
      maxCyclomatic: 25,
      cyclomaticPolicy: 'standard'
    },
    typeAware: false,
    showCascade: true,
    duplicates: {
      nearMiss: false,
      mode: 'exact',
      enabled: true
    },
    viz: {
      enabled: true,
      outputPath: 'scratch/fallow_map.html'
    },
    enforceTargets: true,
    maxTargetPriority: 'high',
    similarCode: {
      enabled: true,
      threshold: 0.95,
      ignoreSameFile: true,
      minLines: 3,
      includeTests: true
    },
    flags: {
      enabled: true,
      trackRetirement: true
    },
    coverage: {
      enabled: true
    },
    security: {
      enabled: true
    },
    minimumVersion: '3.42.0',
    architecture: {
      enabled: true,
      sharedState: false
    },
    mutation: {
      enabled: true,
      runner: 'auto',
      mutantsPerLine: 2,
      functionScope: true,
      typecheck: true
    },
    enforceTemporalCoupling: false,
    minSplitTargetLines: 300
  },
  encoding: {
    enabled: true,
    defaultEncoding: 'utf-8',
    prohibitBom: true,
    detectMojibake: true
  },
  gitSafety: {
    enabled: true,
    preventDestructiveCommands: true
  },
  htmlValidate: {
    enabled: true
  },
  constants: {
    enabled: true
  },
  oxfmt: {
    enabled: true
  },
  oxlint: {
    enabled: true
  },
  packageHygiene: {
    enabled: true,
    ignoreBinaries: ['ffmpeg']
  },
  packageScripts: {
    enabled: true,
    enforceBuildAudit: true,
    recommendedScripts: true
  },
  scriptCommands: {
    enabled: true
  },
  scriptExtensions: {
    enabled: true,
    enforceTypeScript: true,
    allowMjs: false,
    allowCjs: false,
    allowJsScripts: false,
    exemptFiles: []
  },
  scssArchitecture: {
    enabled: true,
    maxNestingDepth: 3,
    scopedMaxNestingDepth: 4,
    allowPixelArtSpacing: false,
    allowedSpacingUnits: [],
    allowScopedColors: false,
    exemptPaths: []
  },
  stylelint: {
    enabled: true,
    order: {
      enabled: true,
      enforceHasBlockPartitioning: true
    }
  },
  templates: {
    enabled: true,
    requireInputIds: true
  },
  testCoverage: {
    enabled: true,
    threshold: 80,
    path: 'scratch/coverage/coverage-final.json',
    runCommand: 'vp test --coverage',
    roots: ['src'],
    extensions: [
      '.ts',
      '.vue',
      '.js',
      '.jsx',
      '.tsx',
      '.mjs',
      '.cjs'
    ],
    exemptGlobs: [],
    directoryThresholds: {},
    enforceInAudit: true
  },
  typeCoverage: {
    enabled: true,
    atLeast: 95,
    strict: true,
    ignoreFiles: []
  },
  vitePlusConfig: {
    enabled: true,
    run: {
      cache: true
    },
    precompress: {
      enabled: true,
      server: 'nginx',
      spa: true,
      report: 'summary',
      threshold: 512
    },
    fmt: {
      enabled: true,
      singleQuote: true,
      semi: true,
      trailingComma: 'none',
      sortPackageJson: true,
      ignorePatterns: [],
      overrides: []
    },
    lint: {
      enabled: true,
      typeAware: true,
      typeCheck: true,
      plugins: [
        'vitest',
        'node',
        'promise',
        'unicorn',
        'typescript',
        'vue',
        'import',
        'jsx-a11y'
      ]
    },
    test: {
      enabled: true,
      projects: {}
    },
    staged: {
      enabled: true,
      rules: {
        '*': 'vp check --fix'
      }
    },
    hooks: {
      enabled: true
    },
    vscode: {
      enabled: true,
      formatOnSave: true,
      defaultFormatter: 'oxc.oxc-vscode'
    }
  },
  domain: {
    enabled: true,
    timezoneVariable: 'APP_TIMEZONE',
    allowedNumericConstantPrefixes: ['GEN_', 'ISO_', 'UTF_8', 'BASE_64', 'RGB_', 'RGBA_', 'WASM_', 'HTML_5', 'CSS_3', 'HTTP_', 'D3_'],
    allowedStoreSetterPrefixes: ['set', 'update', 'clear']
  },
  persistence: {
    enabled: true,
    engine: 'supabase',
    schemaQualified: true,
    dockerContainer: 'supabase-db',
    allowedDatabaseFiles: ['AGENTS.md'],
    allowedHosts: ['localhost', '127.0.0.1'],
    exemptRlsTables: ['_migrations', 'schema_migrations', 'supabase_migrations']
  },
  webPerformance: {
    enabled: true,
    maxDomDepth: 16,
    maxInlineSvgSize: 2048,
    exemptSvgPaths: [],
    exemptImgClasses: [],
    exemptPaths: []
  },
  documentation: {
    enabled: true,
    language: 'en',
    chatLanguage: 'es',
    skillsRoots: ['.agents/skills'],
    agentsSizeBudget: {
      safeBytes: 18000,
      maxBytes: 24000,
      readFileMaxBytes: 46080,
      recommendedMaxLines: 150,
      readFileMaxLines: 800,
      maxEstimatedTokens: 5000,
      modularizationSectionBytes: 6000,
      modularizationLongLineBytes: 1000
    }
  },
  dox: {
    enabled: true,
    ignoreGlobs: ['.agents/**']
  },
  valibot: {
    enabled: true
  },
  security: {
    enabled: true
  },
  animation: {
    enabled: true
  },
  types: {
    enabled: true
  },
  packageDistribution: {
    enabled: false,
    level: 'warning'
  },
  auditorHygiene: {
    enabled: true,
    roots: ['scripts/auditors']
  },
  version: {
    enabled: true,
    autoSyncPublicVersionJson: true
  },
  secretLeaks: {
    enabled: true,
    maskSecrets: true
  },
  queryPerformance: {
    enabled: true,
    excludeMigrationsDir: true
  },
  securityHardening: {
    enabled: true
  },
  codeSimplification: {
    enabled: true,
    maxNestingDepth: 4,
    allowMatrixLoops: false
  },
  ratchet: {
    enabled: true,
    productionRef: 'origin/main',
    baselineFile: '.auditor/audit-baseline.json'
  },
  runner: {
    enabled: true,
    timeoutMs: 0,
    maxStalenessMinutes: 5
  },
  supabaseDocker: {
    enabled: false,
    projectSlug: '',
    upstreamRef: '',
    supabaseDir: '',
    masterEnvFile: '',
    postgres: {
      expectedMajor: 0,
      allowMajorUpgrade: false
    }
  },
  docker: {
    enabled: true,
    requireComposeHealthchecks: true
  },
  modernWebGuidance: {
    enabled: true,
    exemptRules: ['js/structured-clone'],
    maxFiles: 5000
  }
});
