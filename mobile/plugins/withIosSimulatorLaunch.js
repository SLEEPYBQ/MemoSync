const { withDangerousMod, withInfoPlist, withPodfile } = require("@expo/config-plugins")
const fs = require("fs")
const path = require("path")

const SCENE_MANIFEST = {
  UIApplicationSupportsMultipleScenes: false,
  UISceneConfigurations: {
    UIWindowSceneSessionRoleApplication: [
      {
        UISceneConfigurationName: "Default Configuration",
        UISceneDelegateClassName: "AppDelegate",
      },
    ],
  },
}

const FMT_PATCH_MARKER = "MemoSync disables fmt consteval on Apple clang"
const FMT_POST_INSTALL = `
    # ${FMT_PATCH_MARKER}. React Native 0.76's fmt fails to compile on current Xcode.
    fmt_base = File.join(installer.sandbox.root, 'fmt/include/fmt/base.h')
    if File.exist?(fmt_base)
      fmt_text = File.read(fmt_base)
      fmt_patched = fmt_text.sub(
        '#elif defined(__apple_build_version__) && __apple_build_version__ < 14000029L',
        '#elif defined(__apple_build_version__)'
      )
      if fmt_patched != fmt_text
        File.chmod(0644, fmt_base)
        File.write(fmt_base, fmt_patched)
      end
    end
`

function insertOnce(source, needle, insertion) {
  if (source.includes(insertion.trim())) return source
  if (!source.includes(needle)) {
    throw new Error(`withIosSimulatorLaunch could not find insertion point: ${needle}`)
  }
  return source.replace(needle, `${needle}${insertion}`)
}

function patchAppDelegateHeader(contents) {
  if (contents.includes("attachReactNativeWindowToScene:")) return contents
  return contents.replace(
    "@interface AppDelegate : EXAppDelegateWrapper\n\n@end",
    `@interface AppDelegate : EXAppDelegateWrapper

- (void)attachReactNativeWindowToScene:(UIWindowScene *)windowScene
                         launchOptions:(NSDictionary *_Nullable)launchOptions;

@end`,
  )
}

function patchAppDelegateImplementation(contents) {
  if (contents.includes("automaticallyLoadReactNativeWindow = NO")) return contents

  let next = contents
  if (!next.includes("@implementation AppDelegate {")) {
    next = next.replace(
      "@implementation AppDelegate\n",
      `@implementation AppDelegate {
  UIWindowScene *_pendingWindowScene;
  NSDictionary *_pendingLaunchOptions;
}

`,
    )
  }

  next = insertOnce(
    next,
    "  self.initialProps = @{};\n",
    `
  // iOS 27 refuses to launch apps that still create their window from the
  // application delegate. The scene callback below owns the React Native window.
  self.automaticallyLoadReactNativeWindow = NO;
`,
  )

  next = next.replace(
    "  return [super application:application didFinishLaunchingWithOptions:launchOptions];\n}",
    `  BOOL launched = [super application:application didFinishLaunchingWithOptions:launchOptions];
  if (_pendingWindowScene != nil) {
    [self attachReactNativeWindowToScene:_pendingWindowScene launchOptions:_pendingLaunchOptions];
    _pendingWindowScene = nil;
    _pendingLaunchOptions = nil;
  }
  return launched;
}

- (UISceneConfiguration *)application:(UIApplication *)application
configurationForConnectingSceneSession:(UISceneSession *)connectingSceneSession
                             options:(UISceneConnectionOptions *)options
{
  UISceneConfiguration *configuration =
      [[UISceneConfiguration alloc] initWithName:@"Default Configuration"
                                    sessionRole:connectingSceneSession.role];
  configuration.delegateClass = [self class];
  return configuration;
}

- (void)scene:(UIScene *)scene
    willConnectToSession:(UISceneSession *)session
                 options:(UISceneConnectionOptions *)connectionOptions
{
  if (![scene isKindOfClass:[UIWindowScene class]]) {
    return;
  }

  // Info.plist names AppDelegate as the scene delegate, and UIKit may create a
  // second instance for that role. React Native state lives on the application
  // delegate, so forward scene callbacks there.
  id appDelegate = UIApplication.sharedApplication.delegate;
  if (appDelegate != self && [appDelegate isKindOfClass:[AppDelegate class]]) {
    [(AppDelegate *)appDelegate scene:scene willConnectToSession:session options:connectionOptions];
    return;
  }

  NSMutableDictionary *launchOptions = [NSMutableDictionary dictionary];
  UIOpenURLContext *urlContext = connectionOptions.URLContexts.anyObject;
  if (urlContext.URL != nil) {
    launchOptions[UIApplicationLaunchOptionsURLKey] = urlContext.URL;
  }

  // iOS 27 can deliver the scene before didFinishLaunching creates the React
  // Native root view factory. Hold the scene until that setup finishes.
  if (self.rootViewFactory == nil || self.moduleName == nil) {
    _pendingWindowScene = (UIWindowScene *)scene;
    _pendingLaunchOptions = [launchOptions copy];
    return;
  }

  [self attachReactNativeWindowToScene:(UIWindowScene *)scene launchOptions:launchOptions];
}

- (void)attachReactNativeWindowToScene:(UIWindowScene *)windowScene
                         launchOptions:(NSDictionary *)launchOptions
{
  UIView *rootView = [self.rootViewFactory viewWithModuleName:self.moduleName
                                            initialProperties:self.initialProps
                                                launchOptions:launchOptions];
  self.window = [[UIWindow alloc] initWithWindowScene:windowScene];
  UIViewController *rootViewController = [self createRootViewController];
  [self setRootView:rootView toRootViewController:rootViewController];
  self.window.rootViewController = rootViewController;
  [self.window makeKeyAndVisible];
}

- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)URLContexts
{
  id appDelegate = UIApplication.sharedApplication.delegate;
  if (appDelegate != self && [appDelegate isKindOfClass:[AppDelegate class]]) {
    [(AppDelegate *)appDelegate scene:scene openURLContexts:URLContexts];
    return;
  }
  UIOpenURLContext *context = URLContexts.anyObject;
  if (context.URL == nil) {
    return;
  }
  NSMutableDictionary *options = [NSMutableDictionary dictionary];
  if (context.options.sourceApplication != nil) {
    options[UIApplicationOpenURLOptionsSourceApplicationKey] = context.options.sourceApplication;
  }
  if (context.options.annotation != nil) {
    options[UIApplicationOpenURLOptionsAnnotationKey] = context.options.annotation;
  }
  [self application:UIApplication.sharedApplication openURL:context.URL options:options];
}`,
  )

  return next
}

function withIosSceneLifecycle(config) {
  config = withInfoPlist(config, (mod) => {
    mod.modResults.UIApplicationSceneManifest = SCENE_MANIFEST
    return mod
  })

  return withDangerousMod(config, [
    "ios",
    async (mod) => {
      const projectRoot = mod.modRequest.platformProjectRoot
      const projectName = mod.modRequest.projectName ?? "MemoSync"
      const headerPath = path.join(projectRoot, projectName, "AppDelegate.h")
      const implPath = path.join(projectRoot, projectName, "AppDelegate.mm")
      if (fs.existsSync(headerPath)) {
        fs.writeFileSync(headerPath, patchAppDelegateHeader(fs.readFileSync(headerPath, "utf8")))
      }
      if (fs.existsSync(implPath)) {
        fs.writeFileSync(implPath, patchAppDelegateImplementation(fs.readFileSync(implPath, "utf8")))
      }
      return mod
    },
  ])
}

function withFmtAppleClangFix(config) {
  return withPodfile(config, (mod) => {
    if (mod.modResults.contents.includes(FMT_PATCH_MARKER)) return mod
    const needle = "    # This is necessary for Xcode 14, because it signs resource bundles by default"
    if (!mod.modResults.contents.includes(needle)) {
      throw new Error("withIosSimulatorLaunch could not find the Podfile post_install block")
    }
    mod.modResults.contents = mod.modResults.contents.replace(needle, `${FMT_POST_INSTALL}\n${needle}`)
    return mod
  })
}

function withIosSimulatorLaunch(config) {
  config = withIosSceneLifecycle(config)
  config = withFmtAppleClangFix(config)
  return config
}

module.exports = withIosSimulatorLaunch
