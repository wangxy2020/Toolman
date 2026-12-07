# frozen_string_literal: true

# Loaded by SketchupExtension when SuBridge is enabled (default: on).
bridge_rb = File.join(__dir__, 'lib', 'su_bridge.rb')
load bridge_rb
SuBridge.start
