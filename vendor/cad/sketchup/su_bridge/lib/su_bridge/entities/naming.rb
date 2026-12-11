# frozen_string_literal: true

require "securerandom"

module SuBridge
  module Entities
    # Shared Outliner naming for groups created by builders.
    #
    # Chinese SketchUp often shows「组」when both instance name and definition
    # name are blank. Set instance name to the human label; keep definition
    # names unique (SketchUp requires unique definition names — reusing
    # 「Room_北墙」for two groups makes Outliner look like duplicates / wrong type).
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

        # Definition name must be unique and must NOT repeat the instance label,
        # otherwise Chinese SketchUp Outliner looks like the same model twice.
        if group.respond_to?(:definition)
          definition = group.definition
          if definition && definition.respond_to?(:name=)
            entity_id = if group.respond_to?(:entityID)
                          group.entityID
                        else
                          options["entity_id"]
                        end
            unique = "TM_##{entity_id || Time.now.to_i}_#{SecureRandom.hex(2)}"
            begin
              definition.name = unique
            rescue ArgumentError, RuntimeError
              begin
                definition.name = "TM_##{Time.now.to_f}"
              rescue ArgumentError, RuntimeError
                # Keep instance name; definition stays engine-assigned.
              end
            end
          end
        end

        group
      end

      def resolve_label(options, default_prefix)
        options ||= {}

        # Prefer explicit leaf labels. Never let wall_id outrank opening labels.
        explicit =
          options["name"] ||
          options["entity_name"] ||
          options["opening_id"] ||
          options["door_id"] ||
          options["window_id"]

        label = strip_import_prefix(explicit.to_s.strip)
        return label unless label.empty?

        segment = strip_import_prefix(options["wall_segment_id"].to_s.strip)
        return humanize_wall_id(segment) unless segment.empty?

        # Only for plain walls without a piece/opening label.
        wall_id = strip_import_prefix(options["wall_id"].to_s.strip)
        return humanize_wall_id(wall_id) unless wall_id.empty?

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

      def strip_import_prefix(value)
        value.to_s.sub(/\Aimport_\d+_/i, "")
      end

      def humanize_wall_id(value)
        text = strip_import_prefix(value.to_s.strip)
        return text if text.empty?
        if text =~ /\Awall_(\d+)\z/i
          return "墙_#{$1}"
        end
        text
      end
    end
  end
end
