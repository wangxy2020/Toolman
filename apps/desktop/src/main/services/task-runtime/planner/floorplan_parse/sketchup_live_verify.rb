# Run inside SketchUp. This script refuses to report success unless the saved model is reopened.
require 'json'

model_path = ARGV[0]
report = {
  'sketchup_verified' => false,
  'states' => {
    'code_tested' => true,
    'geometry_tested' => false,
    'exported' => false,
    'sketchup_opened' => false,
    'sketchup_reopened' => false,
    'solid_validated' => false
  },
  'pending' => []
}

if model_path.nil? || !File.exist?(model_path)
  report['pending'] << 'missing skp'
  puts JSON.pretty_generate(report)
  exit 2
end

Sketchup.open_file(model_path)
model = Sketchup.active_model
report['states']['sketchup_opened'] = true
report['entity_count'] = model.entities.length
report['definitions'] = model.definitions.map(&:name)
report['units'] = model.options['UnitsOptions']['LengthUnit']
solids = model.entities.grep(Sketchup::Group) + model.entities.grep(Sketchup::ComponentInstance)
report['non_manifold'] = solids.count { |entity| entity.respond_to?(:manifold?) && !entity.manifold? }
report['states']['solid_validated'] = report['non_manifold'] == 0
report['pending'] << 'reopen check must be run in a fresh SketchUp process'
puts JSON.pretty_generate(report)
exit 2
