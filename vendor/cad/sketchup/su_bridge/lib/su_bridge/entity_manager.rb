# frozen_string_literal: true

module SuBridge
  # Manages entity deletion and lookup.
  class EntityManager
    # Get Sketchup reference dynamically to avoid constant resolution issues
    def self.sketchup
      ::Object.const_get('Sketchup')
    end

    # AI-generated content layer names
    AI_LAYERS = [
      "Walls",
      "Doors",
      "Windows",
      "Furniture",
      "Fixtures",
      "Lighting",
      "Materials",
      "Floors",
      "Ceilings",
    ].freeze

    def self.delete(entity_ids)
      deleted = []
      all_entities = model_entities

      entity_ids.each do |id|
        entity = all_entities.find { |e| e.entityID.to_s == id }
        if erase_entity(entity)
          deleted << id
        end
      end

      deleted
    end

    def self.delete_all(layer_names: nil, all_entities: false)
      """Delete all entities in specified layers or all AI layers.

      Args:
        layer_names: Specific layer names to clean. If nil, uses AI_LAYERS.
        all_entities: If true, delete every valid entity in the active model.

      Returns:
        Hash with deleted count and entity_ids
      """
      layers_to_clean = layer_names || AI_LAYERS
      deleted_count = 0
      deleted_ids = []
      clean_floors = layers_to_clean.include?("Floors")
      clean_ceilings = layers_to_clean.include?("Ceilings")

      UndoManager.with_transaction(name: "Cleanup Model", rollback_on_failure: true) do
        # Collect first, erase outermost containers. Deleting nested Floors faces
        # alone leaves empty 地面_* groups on Layer0 that stack on the next rebuild.
        targets = {}
        model_entities.each do |entity|
          next unless valid_entity?(entity)

          layer_name = entity_layer_name(entity)
          name = entity.respond_to?(:name) ? entity.name.to_s : ""
          floor_named = clean_floors && (name.start_with?("地面_") || toolman_attr(entity, "toolman_floor_id"))
          ceiling_named = clean_ceilings && (name.start_with?("吊顶_") || toolman_attr(entity, "toolman_ceiling_id"))
          layer_hit = all_entities || (layer_name && layers_to_clean.include?(layer_name))
          next unless layer_hit || floor_named || ceiling_named

          container = outermost_erasable_container(entity) || entity
          next unless valid_entity?(container)

          id = entity_id_string(container)
          targets[id || container.object_id] = container
        end

        targets.each_value do |entity|
          next unless valid_entity?(entity)

          entity_id = entity_id_string(entity)
          if erase_entity(entity)
            deleted_count += 1
            deleted_ids << entity_id if entity_id
          end
        end
      end

      # Also clean up empty layers
      cleanup_empty_layers(layers_to_clean) unless all_entities

      {
        deleted_count: deleted_count,
        deleted_ids: deleted_ids,
        layers_cleaned: all_entities ? ["*"] : layers_to_clean,
        all_entities: all_entities,
      }
    end

    def self.cleanup_by_tag(tag)
      """Delete entities with specific tag (definition name contains tag)."""
      deleted_count = 0
      deleted_ids = []

      UndoManager.with_transaction(name: "Cleanup by Tag", rollback_on_failure: true) do
        sketchup.active_model.entities.to_a.each do |entity|
          next unless valid_entity?(entity)

          if entity.respond_to?(:definition) && entity.definition
            if entity.definition.name.include?(tag)
              entity_id = entity_id_string(entity)
              if erase_entity(entity)
                deleted_count += 1
                deleted_ids << entity_id if entity_id
              end
            end
          end
        end
      end

      { deleted_count: deleted_count, deleted_ids: deleted_ids, tag: tag }
    end

    TOOLMAN_DICT = "Toolman"
    TOOLMAN_VERSION = "1"

    def self.find_by_id(entity_id)
      all_entities = sketchup.active_model.entities.to_a
      all_entities.find { |e| e.entityID.to_s == entity_id }
    end

    def self.find_by_layer(layer_name)
      layer = sketchup.active_model.layers[layer_name]
      return [] unless layer

      sketchup.active_model.entities.select { |e| e.layer == layer }
    end

    def self.toolman_attr(entity, key)
      return nil unless valid_entity?(entity)
      return nil unless entity.respond_to?(:get_attribute)

      entity.get_attribute(TOOLMAN_DICT, key)
    rescue
      nil
    end

    def self.set_toolman_attrs(entity, attrs)
      return false unless valid_entity?(entity)
      return false unless entity.respond_to?(:set_attribute)

      attrs.each do |key, value|
        next if value.nil?

        entity.set_attribute(TOOLMAN_DICT, key.to_s, value)
      end
      true
    rescue
      false
    end

    def self.toolman_generated?(entity)
      value = toolman_attr(entity, "toolman_generated")
      value == true || value.to_s == "true" || value.to_s == "1"
    end

    # Floor and ceiling recipes own these groups. Wall cleanup must not erase them.
    def self.recipe_surface?(entity)
      return false unless valid_entity?(entity)

      floor_id = toolman_attr(entity, "toolman_floor_id").to_s
      ceiling_id = toolman_attr(entity, "toolman_ceiling_id").to_s
      return true if !floor_id.empty? || !ceiling_id.empty?

      layer_name = entity.respond_to?(:layer) && entity.layer ? entity.layer.name.to_s : ""
      return true if layer_name == "Floors" || layer_name == "Ceilings"

      name = entity.respond_to?(:name) ? entity.name.to_s : ""
      name.start_with?("地面_") || name.start_with?("吊顶_")
    rescue
      false
    end

    def self.model_entities
      model = sketchup.active_model
      return [] unless model
      return [] unless model.respond_to?(:entities)

      entities = model.entities
      return [] unless entities
      top = entities.respond_to?(:to_a) ? entities.to_a : []
      collect_nested_entities(top)
    rescue
      []
    end

    def self.collect_nested_entities(entities)
      found = []
      Array(entities).each do |entity|
        found << entity
        next unless entity.respond_to?(:entities)

        found.concat(collect_nested_entities(entity.entities))
      end
      found
    end

    def self.find_toolman_walls(wall_id: nil, generation_id: nil)
      model_entities.select do |entity|
        next false unless valid_entity?(entity)
        next false unless toolman_generated?(entity)

        if wall_id
          next false unless toolman_attr(entity, "toolman_wall_id").to_s == wall_id.to_s
        end
        if generation_id
          next false unless toolman_attr(entity, "toolman_generation_id").to_s == generation_id.to_s
        end
        true
      end
    end

    # Resolve a wall host for create_door / create_window.
    # Accepts SketchUp entityID, toolman_wall_id (e.g. living_room_south), or instance name.
    def self.find_wall_host(wall_ref)
      ref = wall_ref.to_s.strip
      return nil if ref.empty?

      by_id = model_entities.find { |entity| valid_entity?(entity) && entity_id_string(entity) == ref }
      return by_id if by_id

      by_toolman = find_toolman_walls(wall_id: ref)
      return by_toolman.first if by_toolman.any?

      model_entities.find do |entity|
        next false unless valid_entity?(entity)
        name = entity.respond_to?(:name) ? entity.name.to_s : ""
        name == ref || name.end_with?(ref) || name.include?(ref)
      end
    end

    def self.cleanup_toolman_walls(generation_id: nil, keep_generation_id: nil)
      deleted_count = 0
      deleted_ids = []

      UndoManager.with_transaction(name: "Cleanup Toolman Walls", rollback_on_failure: true) do
        model_entities.each do |entity|
          next unless valid_entity?(entity)
          next unless toolman_generated?(entity)
          next if recipe_surface?(entity)

          entity_generation = toolman_attr(entity, "toolman_generation_id").to_s
          if generation_id
            next unless entity_generation == generation_id.to_s
          elsif keep_generation_id
            next if entity_generation == keep_generation_id.to_s
          end

          entity_id = entity_id_string(entity)
          if erase_entity(entity)
            deleted_count += 1
            deleted_ids << entity_id if entity_id
          end
        end
      end

      {
        deleted_count: deleted_count,
        deleted_ids: deleted_ids,
        toolman_generated: true,
        generation_id: generation_id,
        keep_generation_id: keep_generation_id,
      }
    end

    def self.list_ai_layers
      """Return list of AI-managed layers that exist in model."""
      AI_LAYERS.select do |layer_name|
        sketchup.active_model.layers[layer_name]
      end
    end

    def self.get_entity_summary
      """Get summary of entities by layer for debugging."""
      summary = {}

      sketchup.active_model.entities.each do |entity|
        layer_name = entity.layer ? entity.layer.name : "No Layer"
        summary[layer_name] ||= { count: 0, entity_ids: [] }
        summary[layer_name][:count] += 1
        summary[layer_name][:entity_ids] << entity.entityID.to_s
      end

      summary
    end

    private

    # Prefer deleting the top-level group that owns floor/ceiling faces so we
    # never leave an empty 地面_* husk behind after a layer wipe.
    def self.outermost_erasable_container(entity)
      return nil unless valid_entity?(entity)

      current = entity
      outermost = nil
      while current.respond_to?(:parent)
        parent = current.parent
        break unless parent
        break if parent == sketchup.active_model || parent == sketchup.active_model.entities
        if parent.is_a?(sketchup.const_get("Group")) || parent.is_a?(sketchup.const_get("ComponentInstance"))
          outermost = parent if valid_entity?(parent)
          current = parent
          next
        end
        # EntitiesCollection parent — climb to its parent entity when present.
        if parent.respond_to?(:parent)
          owner = parent.parent
          if owner.is_a?(sketchup.const_get("Group")) || owner.is_a?(sketchup.const_get("ComponentInstance"))
            outermost = owner if valid_entity?(owner)
            current = owner
            next
          end
        end
        break
      end
      outermost
    rescue
      nil
    end

    def self.erase_entity(entity)
      return false unless entity
      return false unless valid_entity?(entity)
      return false unless entity.respond_to?(:erase!)

      entity.erase!
      true
    end

    def self.valid_entity?(entity)
      return false unless entity
      return entity.valid? if entity.respond_to?(:valid?)

      true
    rescue
      false
    end

    def self.entity_id_string(entity)
      return nil unless valid_entity?(entity)

      entity.entityID.to_s
    rescue
      nil
    end

    def self.entity_layer_name(entity)
      return nil unless valid_entity?(entity)

      entity.layer&.name
    rescue
      nil
    end

    def self.cleanup_empty_layers(layer_names)
      """Remove layers that have no entities."""
      layer_names.each do |layer_name|
        layer = sketchup.active_model.layers[layer_name]
        next unless layer

        # Check if any entities use this layer
        entities_on_layer = sketchup.active_model.entities.select do |entity|
          valid_entity?(entity) && entity.layer == layer
        rescue
          false
        end
        if entities_on_layer.empty?
          sketchup.active_model.layers.remove(layer)
        end
      end
    end
  end
end
