require 'json'

package_json_path = File.join(__dir__, '..', 'package.json')
package = if File.exist?(package_json_path)
            JSON.parse(File.read(package_json_path))
          else
            {}
          end

Pod::Spec.new do |s|
  s.name         = 'RatataReactNative'
  s.version      = package['version'] || '0.1.0'
  s.summary      = package['description'] || 'Ratata ultra-efficient native iOS Session Replay engine for React Native and Expo'
  s.homepage     = package['homepage'] || 'https://github.com/BigDog1400/ratata'
  s.license      = package['license'] || 'MIT'
  s.authors      = package['author'] || 'Ratata Contributors'

  s.platforms    = { :ios => '13.4' }
  s.swift_version = '5.9'

  s.source       = { :git => 'https://github.com/BigDog1400/ratata.git', :tag => "v#{s.version}" }

  s.source_files = [
    'Sources/RatataReplayCore/**/*.swift',
    'Sources/RatataReplayUIKit/**/*.swift',
    'Sources/RatataReplaySwiftUI/**/*.swift',
    'Sources/RatataReactNativeBridge/**/*.swift',
    'Bridge/**/*.{h,m,mm}'
  ]
  s.private_header_files = 'Bridge/**/*.h'
  s.exclude_files = 'Tests/**/*'

  s.frameworks      = 'UIKit', 'Foundation', 'CoreGraphics', 'QuartzCore'
  s.weak_frameworks = 'SwiftUI', 'WebKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  if respond_to?(:install_modules_dependencies, true)
    install_modules_dependencies(s)
  else
    s.dependency 'React-Core'
  end

  if defined?(use_expo_modules!) || ENV['RATATA_ENABLE_EXPO_MODULES'] == '1'
    s.dependency 'ExpoModulesCore'
  end
end
