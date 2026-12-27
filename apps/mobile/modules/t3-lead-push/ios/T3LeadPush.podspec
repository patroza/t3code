Pod::Spec.new do |s|
  s.name = 'T3LeadPush'
  s.version = '1.0.0'
  s.summary = 'Takes handled lead notifications off the phone for the T3 Code fork.'
  s.description = 'A silent push names the notifications that are over. This removes them natively, without starting the JavaScript app.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
