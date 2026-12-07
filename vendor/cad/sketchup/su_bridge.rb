# frozen_string_literal: true

# SketchUp picks up every `Plugins/*.rb` on launch.
# This registrar loads SuBridge and starts the socket listener automatically.

require 'sketchup.rb'
require 'extensions.rb'

module SuBridgeExtension
  unless file_loaded?(__FILE__)
    extension = SketchupExtension.new('Toolman SuBridge', 'su_bridge/loader')
    extension.description =
      'Unix-domain socket bridge for Toolman / sketchup-mcp-server ' \
      '(listen on /tmp/su_bridge.sock).'
    extension.version = '0.2.0'
    extension.creator = 'Toolman'
    extension.copyright = 'Toolman Contributors'
    Sketchup.register_extension(extension, true)
    file_loaded(__FILE__)
  end
end
