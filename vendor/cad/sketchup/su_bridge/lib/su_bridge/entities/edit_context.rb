# frozen_string_literal: true

require_relative "group_builder"

module SuBridge
  module Entities
    # Edits addressed in world coordinates for entities at any nesting depth.
    module EditContext
      module_function

      def sketchup
        ::Object.const_get("Sketchup")
      end

      def model_class
        sketchup.const_get("Model")
      end

      # World transformation of the coordinate system of `parent`'s entities
      # (nil for the model root).
      def world_of(parent)
        return nil if parent.nil? || parent.is_a?(model_class)

        path = GroupBuilder.instance_path(parent)
        raise ::SuBridge::UndoManager::ValidationError, "#{GroupBuilder.parent_label(parent)} has no placed instance" if path.nil?

        path.map(&:transformation).reduce { |outer, inner| outer * inner }
      end

      def localize(world_transform, parent)
        world = world_of(parent)
        world ? world.inverse * world_transform * world : world_transform
      end

      def entities_of(parent)
        parent.entities
      end

      # Applies a world-space transformation to entities wherever they sit
      # (groups, components and loose geometry alike).
      def transform_in_world(entities, world_transform)
        entities.group_by(&:parent).each do |parent, members|
          entities_of(parent).transform_entities(localize(world_transform, parent), members)
        end
      end

      def instance?(entity)
        entity.is_a?(sketchup.const_get("Group")) || entity.is_a?(sketchup.const_get("ComponentInstance"))
      end

      # A copy beside the original, in the same parent.
      def duplicate(entity)
        unless instance?(entity)
          raise ::SuBridge::UndoManager::ValidationError,
                "entity #{entity.entityID} is loose geometry; group it first, then copy the group"
        end
        return entity.copy if entity.is_a?(sketchup.const_get("Group"))

        copy = entities_of(entity.parent).add_instance(entity.definition, entity.transformation)
        carry_over(entity, copy)
        copy
      end

      # Moves groups/components into another group or component, keeping their
      # place in the world. Returns the new entities in input order.
      def move_into(entities, target)
        unless instance?(target)
          raise ::SuBridge::UndoManager::ValidationError, "target #{target.entityID} is not a group or component"
        end

        target_world = world_of(target.parent)
        target_world = target_world ? target_world * target.transformation : target.transformation
        entities.map do |entity|
          validate_movable(entity, target)
          source_world = world_of(entity.parent)
          world = source_world ? source_world * entity.transformation : entity.transformation
          moved = target.definition.entities.add_instance(entity.definition, target_world.inverse * world)
          unless moved && moved.parent == target.definition
            raise ::SuBridge::UndoManager::ValidationError,
                  "SketchUp did not place #{entity.entityID} inside the target; the model was left unchanged"
          end
          carry_over(entity, moved)
          entities_of(entity.parent).erase_entities([entity])
          moved
        end
      end

      def validate_movable(entity, target)
        unless instance?(entity)
          raise ::SuBridge::UndoManager::ValidationError,
                "entity #{entity.entityID} is loose geometry; only groups and components can be moved into another group"
        end
        if entity.parent == target.definition
          raise ::SuBridge::UndoManager::ValidationError,
                "entity #{entity.entityID} is already directly inside #{target.respond_to?(:name) ? target.name : target.entityID}; " \
                "to wrap members of a group into a sub-group use create_group"
        end
        if entity.equal?(target) || contains?(entity, target)
          raise ::SuBridge::UndoManager::ValidationError, "cannot move #{entity.entityID} into itself or its own content"
        end
      end

      def contains?(entity, target)
        current = target.parent
        until current.nil? || current.is_a?(model_class)
          return true if current.equal?(entity.definition)

          instance = current.respond_to?(:instances) ? current.instances.first : nil
          current = instance&.parent
        end
        false
      end

      def carry_over(source, copy)
        copy.name = source.name if source.respond_to?(:name) && copy.respond_to?(:name=)
        copy.layer = source.layer if source.respond_to?(:layer) && copy.respond_to?(:layer=)
        copy.material = source.material if source.respond_to?(:material) && copy.respond_to?(:material=)
        Array(source.respond_to?(:attribute_dictionaries) ? source.attribute_dictionaries : nil).each do |dictionary|
          dictionary.each_pair { |key, value| copy.set_attribute(dictionary.name, key, value) }
        end
      end
    end
  end
end
