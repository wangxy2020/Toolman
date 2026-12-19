# frozen_string_literal: true

module SuBridge
  module Entities
    # Applies materials and textures to entities with color and scale support.
    class MaterialApplier
      # Get Sketchup reference dynamically to avoid constant resolution issues
      def self.sketchup
        ::Object.const_get('Sketchup')
      end

      NESTED_MODES = %w[keep replace].freeze
      OPTIONAL_KEYS = %i[nested_kept_materials nested_replaced_materials faces_in_shared_definition].freeze

      # nested "keep" is SketchUp's own paint bucket on a group: the group takes the
      # material and only parts without a material of their own (no frame, no glass
      # already set) show it. "replace" repaints every nested face and sub-group.
      def self.apply(entity_ids, material_id: nil, color: nil, texture_scale: nil, all_instances: false, opacity: nil,
                     nested: "keep")
        wanted = entity_ids.map(&:to_s)
        entities = find_entities(wanted)
        not_found = wanted - entities.map { |entity| entity.entityID.to_s }
        if entities.empty?
          raise ::SuBridge::UndoManager::EntityNotFoundError, "Entities not found: #{not_found.join(', ')}"
        end

        validate_opacity!(opacity)
        unless NESTED_MODES.include?(nested.to_s)
          raise ::SuBridge::UndoManager::ValidationError, "nested must be one of #{NESTED_MODES.join(', ')}; got #{nested.inspect}"
        end
        replace = nested.to_s == "replace"
        existed = !material_id.nil? && !sketchup.active_model.materials[material_id].nil?
        material = find_or_create_material(material_id, color, texture_scale, opacity)
        made_unique = []
        nested_kept = Hash.new(0)
        nested_replaced = Hash.new(0)
        shared_faces = {}
        transaction do
          entities.each do |entity|
            if face?(entity)
              entity.material = material
              entity.back_material = material if entity.respond_to?(:back_material=)
              count = shared_instance_count(entity.parent)
              shared_faces[entity.entityID.to_s] = count if count > 1
              next
            end

            if replace
              made_unique << entity.entityID.to_s if !all_instances && make_unique_if_shared(entity)
              tally_nested(entity) { |name| nested_replaced[name] += 1 }
              apply_to_entity(entity, material, texture_scale, all_instances: all_instances)
            else
              entity.material = material if entity.respond_to?(:material=)
              apply_texture_scale(entity, texture_scale) if texture_scale
              tally_nested(entity) { |name| nested_kept[name] += 1 }
            end
          end
        end

        {
          applied_to: entities.length,
          applied_ids: entities.map { |entity| entity.entityID.to_s },
          not_found: not_found,
          made_unique: made_unique,
          material_name: material.name,
          material_reused: existed,
          material_color: color_hex(material),
          material_opacity: material.respond_to?(:alpha) ? material.alpha : nil,
          nested: nested.to_s,
          nested_kept_materials: nested_kept,
          nested_replaced_materials: nested_replaced,
          faces_in_shared_definition: shared_faces,
        }.reject { |key, value| OPTIONAL_KEYS.include?(key) && value.empty? }
      end

      def self.face?(entity)
        entity.is_a?(sketchup.const_get("Face"))
      rescue NameError
        false
      end

      # Nested faces and sub-groups/components that carry their own material, by name.
      def self.tally_nested(entity, &block)
        children = if entity.respond_to?(:definition) && entity.definition.respond_to?(:entities)
                     entity.definition.entities
                   elsif entity.respond_to?(:entities)
                     entity.entities
                   end
        return unless children

        children.to_a.each do |child|
          own = child.respond_to?(:material) ? child.material : nil
          block.call(own.name.to_s) if own
          tally_nested(child, &block) unless own
        end
      end

      def self.shared_instance_count(parent)
        parent.respond_to?(:instances) ? parent.instances.length : 1
      end

      def self.validate_opacity!(opacity)
        return if opacity.nil?
        return if opacity.is_a?(Numeric) && opacity > 0 && opacity <= 1

        raise ::SuBridge::UndoManager::ValidationError, "opacity must be a number in (0, 1]; got #{opacity.inspect}"
      end

      def self.color_hex(material)
        color = material.respond_to?(:color) ? material.color : nil
        return nil unless color.respond_to?(:red)

        format("#%02X%02X%02X", color.red, color.green, color.blue)
      end

      # Painting nested faces edits the definition, which every copy shares.
      def self.make_unique_if_shared(entity)
        return false unless entity.respond_to?(:make_unique) && entity.respond_to?(:definition)

        definition = entity.definition
        count = definition.respond_to?(:instances) ? definition.instances.length : 1
        return false unless count > 1

        entity.make_unique
        true
      end

      def self.apply_to_face(face, color: nil, texture_scale: nil)
        material = find_or_create_material(nil, color, texture_scale)
        face.material = material
        apply_texture_scale(face, texture_scale) if texture_scale
      end

      def self.apply_to_entity(entity, material, texture_scale = nil, all_instances: true)
        entity.material = material if entity.respond_to?(:material=)
        paint_nested_faces(entity, material, all_instances: all_instances)
        if texture_scale && entity.respond_to?(:texture_scale=)
          apply_texture_scale(entity, texture_scale)
        end
      end

      def self.paint_nested_faces(entity, material, all_instances: true)
        children = if entity.respond_to?(:entities)
                     entity.entities
                   elsif entity.respond_to?(:definition) && entity.definition.respond_to?(:entities)
                     entity.definition.entities
                   end
        return unless children

        children.to_a.each do |child|
          make_unique_if_shared(child) unless all_instances
          child.material = material if child.respond_to?(:material=)
          paint_nested_faces(child, material, all_instances: all_instances)
        end
      end

      def self.apply_style(style_name, entity_ids: nil)
        style = STYLE_PRESETS[style_name]
        raise ValidationError, "Unknown style: #{style_name}" unless style

        results = []
        entities = entity_ids ? find_entities(entity_ids) : all_faces

        style["materials"].each do |mat_def|
          material = find_or_create_material(
            mat_def["id"],
            mat_def["color"],
            mat_def["texture_scale"]
          )

          # Apply to matching entities (simplified - would need better matching)
          entities.each do |entity|
            if matches_criteria(entity, mat_def["criteria"])
              entity.material = material
              results << { entity_id: entity.entityID.to_s, material: mat_def["id"] }
            end
          end
        end

        results
      end

      # An existing material of that name is reused unchanged: other entities may use it.
      def self.find_or_create_material(material_id, color = nil, texture_scale = nil, opacity = nil)
        if material_id
          existing = sketchup.active_model.materials[material_id]
          return existing if existing
        end

        unless color
          raise ::SuBridge::UndoManager::ValidationError,
                "no material named #{material_id.inspect} in the model; pass color (and opacity for " \
                "see-through materials) to create it, or use a name from get_scene_info materials"
        end

        material = create_material_from_color(color, material_id || "CustomMaterial")
        material.alpha = opacity.to_f if opacity
        apply_texture_scale_to_material(material, texture_scale) if texture_scale
        material
      end

      def self.create_material_from_color(color_input, name)
        color = parse_color(color_input)
        material = sketchup.active_model.materials.add(name)
        material.color = color
        material
      end

      def self.parse_color(color_input)
        case color_input
        when String
          if color_input.start_with?("#")
            # Hex color
            hex = color_input[1..7]
            r = hex[0..1].to_i(16)
            g = hex[2..3].to_i(16)
            b = hex[4..5].to_i(16)
            return sketchup.const_get("Color").new(r, g, b)
          else
            # Named color or RGB array string
            return sketchup.const_get("Color").new(color_input)
          end
        when Array
          # RGB array [r, g, b]
          return sketchup.const_get("Color").new(color_input[0], color_input[1], color_input[2])
        when sketchup.const_get("Color")
          return color_input
        else
          return sketchup.const_get("Color").new(128, 128, 128) # Default gray
        end
      end

      def self.apply_texture_scale(entity, scale)
        return unless scale && entity.respond_to?(:texture_scale)

        if entity.is_a?(sketchup.const_get("Face"))
          # Get the face's mesh for texture coordinates
          mesh = entity.mesh
          # Texture scale is applied to material
        end

        # Set texture tiling
        if entity.material
          entity.material.texture.scale(
            scale[0].to_f / 1000.0,
            scale[1].to_f / 1000.0
          )
        end
      end

      def self.apply_texture_scale_to_material(material, scale)
        return unless scale && material

        material.texture.scale(
          scale[0].to_f / 1000.0,
          scale[1].to_f / 1000.0
        )
      end

      def self.find_entities(entity_ids)
        wanted = entity_ids.map(&:to_s)
        found = []
        walk_entities(sketchup.active_model.entities) do |entity|
          found << entity if wanted.include?(entity.entityID.to_s)
        end
        found
      end

      def self.all_faces
        found = []
        walk_entities(sketchup.active_model.entities) do |entity|
          found << entity if entity.is_a?(sketchup.const_get("Group")) || entity.is_a?(sketchup.const_get("ComponentInstance"))
        end
        found
      end

      def self.walk_entities(entities, &block)
        entities.each do |entity|
          block.call(entity)
          if entity.respond_to?(:entities)
            walk_entities(entity.entities, &block)
          elsif entity.respond_to?(:definition) && entity.definition.respond_to?(:entities)
            walk_entities(entity.definition.entities, &block)
          end
        end
      end

      def self.matches_criteria(entity, criteria)
        return true unless criteria

        kind = criteria["type"].to_s
        layer = entity.respond_to?(:layer) && entity.layer ? entity.layer.name.to_s : ""
        name = entity.respond_to?(:name) ? entity.name.to_s : ""
        case kind
        when "wall"
          layer == "Walls" || name.start_with?("墙_")
        when "floor"
          layer == "Floors" || name.start_with?("地面_")
        when "ceiling"
          layer == "Ceilings" || name.start_with?("吊顶_")
        when "furniture"
          layer == "Furniture"
        when "trim"
          layer == "Trim" || name.include?("踢脚")
        else
          false
        end
      end

      def self.transaction
        model = sketchup.active_model
        model.start_operation("Apply Material", true)
        begin
          result = yield
          model.commit_operation
          result
        rescue => e
          model.abort_operation
          raise e
        end
      end

      # Style presets (simplified - full definitions in skills/styles/SKILL.md)
      STYLE_PRESETS = {
        "japandi_cream" => {
          "name" => "Japandi Cream",
          "materials" => [
            { "id" => "japandi_wall_cream", "color" => "#F5F0E8", "criteria" => { "type" => "wall" } },
            { "id" => "japandi_wood_oak", "color" => "#C4A77D", "criteria" => { "type" => "floor" } },
          ]
        },
        "modern_industrial" => {
          "name" => "Modern Industrial",
          "materials" => [
            { "id" => "industrial_concrete", "color" => "#B8B5B0", "criteria" => { "type" => "wall" } },
            { "id" => "industrial_metal_black", "color" => "#2A2A2A", "criteria" => { "type" => "furniture" } },
          ]
        },
        "scandinavian" => {
          "name" => "Scandinavian",
          "materials" => [
            { "id" => "scandi_wall_white", "color" => "#FAFAFA", "criteria" => { "type" => "wall" } },
            { "id" => "scandi_floor_light_wood", "color" => "#E8DCC8", "criteria" => { "type" => "floor" } },
            { "id" => "scandi_wood_oak", "color" => "#D4B896", "criteria" => { "type" => "furniture" } },
            { "id" => "scandi_trim_white", "color" => "#FFFFFF", "criteria" => { "type" => "trim" } },
          ]
        },
        "mediterranean" => {
          "name" => "Mediterranean",
          "materials" => [
            { "id" => "mediterr_wall_terracotta", "color" => "#D4A574", "criteria" => { "type" => "wall" } },
            { "id" => "mediterr_floor_tile", "color" => "#C17F59", "criteria" => { "type" => "floor" } },
            { "id" => "mediterr_wood_warm", "color" => "#8B5A2B", "criteria" => { "type" => "furniture" } },
            { "id" => "mediterr_blue_accent", "color" => "#5B7C99", "criteria" => { "type" => "trim" } },
          ]
        },
        "bohemian" => {
          "name" => "Bohemian",
          "materials" => [
            { "id" => "boho_wall_cream", "color" => "#F5E6D3", "criteria" => { "type" => "wall" } },
            { "id" => "boho_floor_terracotta", "color" => "#C67B5C", "criteria" => { "type" => "floor" } },
            { "id" => "boho_wood_walnut", "color" => "#5D4037", "criteria" => { "type" => "furniture" } },
            { "id" => "boho_pattern_accent", "color" => "#D4A574", "criteria" => { "type" => "trim" } },
          ]
        },
        "contemporary_minimalist" => {
          "name" => "Contemporary Minimalist",
          "materials" => [
            { "id" => "minimal_wall_pure_white", "color" => "#F5F5F5", "criteria" => { "type" => "wall" } },
            { "id" => "minimal_floor_concrete", "color" => "#9E9E9E", "criteria" => { "type" => "floor" } },
            { "id" => "minimal_metal_chrome", "color" => "#757575", "criteria" => { "type" => "furniture" } },
            { "id" => "minimal_trim_matte", "color" => "#EEEEEE", "criteria" => { "type" => "trim" } },
          ]
        },
      }.freeze

      class ValidationError < StandardError; end
    end
  end
end
