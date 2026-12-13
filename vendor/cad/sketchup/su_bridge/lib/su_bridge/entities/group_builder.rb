# frozen_string_literal: true

module SuBridge
  module Entities
    # Handles group and component creation.
    class GroupBuilder
      # Get Sketchup reference dynamically to avoid constant resolution issues
      def self.sketchup
        ::Object.const_get('Sketchup')
      end

      def self.create(entity_ids, name = nil)
        entities = find_entities(entity_ids)
        raise ::SuBridge::UndoManager::EntityNotFoundError, "No entities found for IDs: #{entity_ids.join(', ')}" if entities.empty?

        group = sketchup.active_model.entities.add_group(entities)
        group.name = name if name

        group
      end

      def self.create_component(entity_ids, name = nil)
        entities = find_entities(entity_ids)
        raise ::SuBridge::UndoManager::EntityNotFoundError, "No entities found for IDs: #{entity_ids.join(', ')}" if entities.empty?

        definition = sketchup.active_model.definitions.add(name || "Component")
        group = definition.entities.add_group(entities)

        # Add instance to the model
        sketchup.active_model.active_entities.add_instance(definition, ORIGIN)
      end

      private

      def self.find_entities(entity_ids)
        # create_group requires members in the same Entities collection (top-level here).
        # Nested regrouping must be done bottom-up while child groups are still top-level.
        wanted = entity_ids.map(&:to_s)
        sketchup.active_model.entities.to_a.select { |e| wanted.include?(e.entityID.to_s) }
      end
    end
  end
end
