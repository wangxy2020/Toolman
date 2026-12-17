# frozen_string_literal: true

# SketchUp picks up every `Plugins/*.rb` on launch.
# This registrar loads SuBridge and starts the socket listener automatically.

require 'sketchup.rb'
require 'extensions.rb'

# Extension Manager shows this registrar version. Keep it on SuBridge::VERSION.
su_bridge_version = File.join(__dir__, 'su_bridge', 'lib', 'su_bridge', 'version.rb')
load su_bridge_version if File.exist?(su_bridge_version)

module SuBridgeExtension
  unless file_loaded?(__FILE__)
    extension = SketchupExtension.new('Toolman SuBridge', 'su_bridge/loader')
    extension.description =
      'Unix-domain socket bridge for Toolman / sketchup-mcp-server ' \
      '(listen on /tmp/su_bridge.sock).'
    extension.version = defined?(SuBridge::VERSION) ? SuBridge::VERSION : '1.1.6'
    extension.creator = 'Toolman'
    extension.copyright = 'Toolman Contributors'
    Sketchup.register_extension(extension, true)
    file_loaded(__FILE__)
  end
end
