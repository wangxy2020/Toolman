# frozen_string_literal: true

module SuBridge
  module Entities
    # Handles group and component creation.
    class GroupBuilder
      # Get Sketchup reference dynamically to avoid constant resolution issues
      def self.sketchup
        ::Object.const_get('Sketchup')
      end

      # Groups the entities inside the collection that holds them, so members
      # nested in a group become a sub-group of that group.
      def self.create(entities, name = nil)
        if entities.empty?
          raise ::SuBridge::UndoManager::ValidationError,
                "entity_ids is empty; pass the ids of the entities to put in the new group (query_entities returns them)"
        end

        parents = entities.map(&:parent).uniq
        unless parents.length == 1
          labels = parents.map { |parent| parent_label(parent) }
          raise ::SuBridge::UndoManager::ValidationError,
                "entities live in different groups (#{labels.join(' / ')}); group the members of one parent at a time"
        end

        parent = parents.first
        group = within_edit_context(parent) { parent.entities.add_group(entities) }
        verify_moved!(group, parent, entities)
        group.name = name if name

        [group, parent]
      end

      # Raising lets the surrounding operation roll the model back, so a wrong
      # result is never left behind and nothing is erased to "fix" it.
      def self.verify_moved!(group, parent, members)
        moved = members.count { |member| member.parent == group.definition }
        return if group.parent == parent && group.entities.length == members.length && moved == members.length

        raise ::SuBridge::UndoManager::ValidationError,
              "SketchUp did not move the #{members.length} members into a new group inside #{parent_label(parent)} " \
              "(got a group in #{parent_label(group.parent)} holding #{group.entities.length}, #{moved} of them the members); " \
              "the model was left unchanged"
      end

      # Entities#add_group only moves members of the active edit context, so
      # open the parent group for editing while grouping, then restore.
      def self.within_edit_context(parent)
        model = sketchup.active_model
        return yield if model.nil? || model.active_entities == parent.entities

        path = instance_path(parent)
        return yield if path.nil? || !model.respond_to?(:active_path=)

        saved = model.active_path
        begin
          model.active_path = path
        rescue ArgumentError
          return yield
        end
        begin
          yield
        ensure
          model.active_path = saved
        end
      end

      def self.instance_path(parent)
        path = []
        current = parent
        until current.nil? || current.is_a?(sketchup.const_get("Model"))
          instance = current.respond_to?(:instances) ? current.instances.first : nil
          return nil unless instance

          path.unshift(instance)
          current = instance.parent
        end
        path
      end

      def self.parent_label(parent)
        return "model" if parent.is_a?(sketchup.const_get("Model"))

        instance = parent.respond_to?(:instances) ? parent.instances.first : nil
        label = instance && instance.respond_to?(:name) ? instance.name.to_s : ""
        label = parent.name.to_s if label.empty? && parent.respond_to?(:name)
        label.empty? ? "group" : label
      end

      def self.create_component(entity_ids, name = nil)
        wanted = entity_ids.map(&:to_s)
        entities = sketchup.active_model.entities.to_a.select { |e| wanted.include?(e.entityID.to_s) }
        raise ::SuBridge::UndoManager::EntityNotFoundError, "No entities found for IDs: #{entity_ids.join(', ')}" if entities.empty?

        definition = sketchup.active_model.definitions.add(name || "Component")
        group = definition.entities.add_group(entities)

        # Add instance to the model
        sketchup.active_model.active_entities.add_instance(definition, ORIGIN)
      end
    end
  end
end
