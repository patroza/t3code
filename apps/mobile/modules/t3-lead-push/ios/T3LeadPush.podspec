Pod::Spec.new do |s|
  s.name = 'T3LeadPush'
  s.version = '1.0.0'
  s.summary = 'Lead notifications of the T3 Code fork: answers them and takes handled ones down.'
  s.description = 'Sends an answer given on a notification, and removes the notifications a silent push names. Both natively, because the JavaScript app may be closed or the phone locked.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.dependency 'ExpoNotifications'
  s.source_files = '*.swift'
end
