# frozen_string_literal: true

module SuBridge
  module Entities
    # Shared Outliner naming for groups created by builders.
    #
    # Chinese SketchUp often shows「组」when both instance name and definition
    # name are blank. Set both whenever possible.
    module Naming
      SIDE_LABELS = {
        "south" => "南墙",
        "east" => "东墙",
        "north" => "北墙",
        "west" => "西墙",
        "South" => "南墙",
        "East" => "东墙",
        "North" => "北墙",
        "West" => "西墙",
      }.freeze

      PREFIX_LABELS = {
        "Wall" => "墙",
        "Box" => "盒子",
        "Door" => "门",
        "Window" => "窗",
        "Stairs" => "楼梯",
      }.freeze

      module_function

      def apply_group_name(group, options, default_prefix)
        return group unless group.respond_to?(:name=)

        label = resolve_label(options, default_prefix)
        group.name = label

        # Outliner in many locales falls back to definition name /「组」.
        if group.respond_to?(:definition)
          definition = group.definition
          if definition && definition.respond_to?(:name=)
            begin
              definition.name = label if definition.name.to_s.strip.empty? || definition.name.to_s == label
              # Always try to align definition name for clarity in Outliner.
              definition.name = label
            rescue ArgumentError, RuntimeError
              # Definition names must be unique — keep instance name at least.
            end
          end
        end

        group
      end

      def resolve_label(options, default_prefix)
        options ||= {}

        explicit =
          options["name"] ||
          options["entity_name"] ||
          options["wall_id"] ||
          options["wall_segment_id"] ||
          options["opening_id"] ||
          options["door_id"] ||
          options["window_id"]

        label = explicit.to_s.strip
        return label unless label.empty?

        space_id = options["space_id"].to_s.strip
        wall_side = options["wall_side"].to_s.strip
        unless space_id.empty? || wall_side.empty?
          side = SIDE_LABELS[wall_side] || wall_side
          return "#{space_id}_#{side}"
        end

        prefix = PREFIX_LABELS[default_prefix] || default_prefix
        entity_id = options["entity_id"]
        "#{prefix}_#{entity_id || Time.now.to_i}"
      end
    end
  end
end
