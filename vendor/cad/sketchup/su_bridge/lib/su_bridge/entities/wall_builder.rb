# frozen_string_literal: true

require "matrix"
require "su_bridge/entity_manager"

module SuBridge
  module Entities
    # Builds walls in SketchUp with alignment support.
    class WallBuilder
      # Get Sketchup reference dynamically to avoid constant resolution issues
      def self.sketchup
        ::Object.const_get('Sketchup')
      end

      # Convert mm to inches (SketchUp internal unit)
      def self.mm_to_inch(mm)
        mm.to_f / 25.4
      end

      ALIGNMENT_MODES = ["center", "inner", "outer"].freeze
      MIN_PIECE_LENGTH = 1.0
      MIN_SIDE_PIECE = 20.0
      DEFAULT_MARKER_THICKNESS = 20.0
      # Interior leaves are commonly 40–45 mm. Use the drawing thickness when given.
      DEFAULT_DOOR_LEAF_THICKNESS = 45.0

      def self.create(start:, end_point:, height:, thickness:, alignment: "center", options: {}, default_prefix: "Wall")
        validate_params!(start, end_point, height, thickness, alignment)

        vertices = calculate_vertices(start, end_point, height, thickness, alignment)
        vertices = apply_end_cuts(vertices, options["end_cuts"] || options[:end_cuts], thickness)

        # Create the wall as a group of faces
        wall_group = create_wall_group(vertices, options, default_prefix: default_prefix)

        wall_group
      end

      def self.create_with_openings(start:, end_point:, height:, thickness:, openings:, alignment: "center", options: {})
        validate_params!(start, end_point, height, thickness, alignment)
        raise ::SuBridge::UndoManager::ValidationError, "openings required" unless openings.is_a?(Array)

        p1 = Vector3d.new(*start)
        p2 = Vector3d.new(*end_point)
        direction = p2 - p1
        length = direction.r
        raise ::SuBridge::UndoManager::ValidationError, "Wall length must be > 0" if length < MIN_PIECE_LENGTH

        direction = direction / length
        normalized_openings = normalize_openings(openings, length, height)
        wall_cuts = options["end_cuts"] || options[:end_cuts]

        wall_groups = []
        opening_results = []
        cursor = 0.0

        normalized_openings.each_with_index do |opening, index|
          opening_start = opening[:offset]
          opening_end = opening[:offset] + opening[:width]

          before_group = create_wall_piece(
            p1,
            direction,
            cursor,
            opening_start,
            0.0,
            height,
            thickness,
            alignment,
            options,
            "#{options['wall_segment_id'] || options['wall_id']}_solid_#{index + 1}_before",
            wall_cuts: wall_cuts,
            wall_length: length
          )
          wall_groups << before_group if before_group

          sill_group = create_wall_piece(
            p1,
            direction,
            opening_start,
            opening_end,
            0.0,
            opening[:sill_height],
            thickness,
            alignment,
            options,
            "#{opening[:opening_id]}_sill",
            opening: opening,
            wall_cuts: wall_cuts,
            wall_length: length
          )
          wall_groups << sill_group if sill_group

          header_base = opening[:sill_height] + opening[:height]
          header_group = create_wall_piece(
            p1,
            direction,
            opening_start,
            opening_end,
            header_base,
            height - header_base,
            thickness,
            alignment,
            options,
            "#{opening[:opening_id]}_header",
            opening: opening,
            wall_cuts: wall_cuts,
            wall_length: length
          )
          wall_groups << header_group if header_group

          marker_group = create_opening_marker(
            p1,
            direction,
            opening,
            thickness,
            alignment,
            options
          )
          # Keep door/window markers in the entity list so callers/organize see them.
          wall_groups << marker_group if marker_group

          opening_results << {
            opening_id: opening[:opening_id],
            entity_ids: marker_group ? [marker_group.entityID.to_s] : [],
            spatial_delta: marker_group ? spatial_delta(marker_group) : {},
            status: "success",
          }

          cursor = opening_end
        end

        segment_base = options["wall_segment_id"] || options["wall_id"]
        first = normalized_openings.first
        last = normalized_openings.last
        if first && first[:offset] <= MIN_PIECE_LENGTH
          wedge = create_cut_end_wedge(
            p1, direction, "start", first, wall_cuts, length, thickness, alignment, options, "#{segment_base}_solid_start_wedge"
          )
          wall_groups << wedge if wedge
        end
        if last && cursor >= length - MIN_PIECE_LENGTH
          wedge = create_cut_end_wedge(
            p1, direction, "end", last, wall_cuts, length, thickness, alignment, options, "#{segment_base}_solid_end_wedge"
          )
          wall_groups << wedge if wedge
        end

        after_group = create_wall_piece(
          p1,
          direction,
          cursor,
          length,
          0.0,
          height,
          thickness,
          alignment,
          options,
          "#{options['wall_segment_id'] || options['wall_id']}_solid_after",
          wall_cuts: wall_cuts,
          wall_length: length
        )
        wall_groups << after_group if after_group

        {
          entity_ids: wall_groups.map { |group| group.entityID.to_s },
          wall_entity_ids: wall_groups.map { |group| group.entityID.to_s },
          opening_results: opening_results,
          spatial_delta: merged_spatial_delta(wall_groups),
          model_revision: 1,
          elapsed_ms: 0,
          wall_piece_count: wall_groups.length,
          opening_count: normalized_openings.length,
        }
      end

      def self.calculate_vertices(start, end_point, height, thickness, alignment)
        p1 = Vector3d.new(*start)
        p2 = Vector3d.new(*end_point)

        # Direction vector along wall
        direction = p2 - p1
        length = direction.r
        raise ::SuBridge::UndoManager::ValidationError, "Wall length must be > 0" if length < 1

        direction = direction / length  # Normalize

        # Perpendicular normal (Z-up, points left of wall direction)
        # N = [-dy, dx, 0]
        normal = Vector3d.new(-direction[1], direction[0], 0)

        # Calculate offset based on alignment
        offset = case alignment
                when "center" then thickness / 2.0
                when "inner" then thickness.to_f
                when "outer" then 0.0
                else thickness / 2.0
                end

        # Calculate the 4 bottom vertices
        offset_vec = normal * offset

        v1 = p1 + offset_vec                    # bottom-left at start
        v2 = p1 - normal * (thickness - offset)  # bottom-right at start
        v3 = p2 - normal * (thickness - offset)  # bottom-right at end
        v4 = p2 + offset_vec                    # bottom-left at end

        # Extrude up by height
        height_vec = Vector3d.new(0, 0, height)
        v5 = v1 + height_vec  # top-left at start
        v6 = v2 + height_vec  # top-right at start
        v7 = v3 + height_vec  # top-right at end
        v8 = v4 + height_vec  # top-left at end

        [v1.to_a, v2.to_a, v3.to_a, v4.to_a, v5.to_a, v6.to_a, v7.to_a, v8.to_a]
      end

      END_CUT_MAX_REACH_FACTOR = 6.0

      # end_cuts: {"start" => [[lx, ly], [rx, ry]], "end" => [...]} — XY corners
      # (left = left-hand normal of the path) that replace the square end of an
      # oblique joint. Malformed or far-off corners are ignored, not fatal.
      def self.apply_end_cuts(vertices, end_cuts, thickness)
        return vertices unless end_cuts.is_a?(Hash)

        result = vertices.map(&:dup)
        reach = thickness.to_f * END_CUT_MAX_REACH_FACTOR + 60.0
        { "start" => [0, 1], "end" => [3, 2] }.each do |key, (left_index, right_index)|
          corners = end_cuts[key] || end_cuts[key.to_sym]
          next unless corners.is_a?(Array) && corners.length == 2

          points = corners.map do |corner|
            next nil unless corner.is_a?(Array) && corner.length >= 2

            x = Float(corner[0]) rescue nil
            y = Float(corner[1]) rescue nil
            x && y && x.finite? && y.finite? ? [x, y] : nil
          end
          next if points.any?(&:nil?)

          base = result[left_index]
          next unless points.all? { |px, py| Math.hypot(px - base[0], py - base[1]) <= reach }

          [left_index, right_index].each_with_index do |index, corner_index|
            px, py = points[corner_index]
            result[index] = [px, py, result[index][2]]
            result[index + 4] = [px, py, result[index + 4][2]]
          end
        end
        result
      end

      def self.create_wall_group(vertices, options, default_prefix: "Wall")
        model = sketchup.active_model
        entities = model.entities

        # Convert mm to inches for SketchUp (SketchUp uses inches internally)
        pts = vertices.map { |v| Geom::Point3d.new(mm_to_inch(v[0]), mm_to_inch(v[1]), mm_to_inch(v[2])) }

        # Create empty group first, then add faces to group's entities
        group = entities.add_group

        v1, v2, _v3, v4 = vertices.map { |vertex| Vector3d.new(*vertex) }
        direction = normalized_vector(v4 - v1)
        # From the wall direction, not the end edge: a cut end edge is skewed.
        positive_normal = normalized_vector(Vector3d.new(-direction[1], direction[0], 0))
        positive_normal = normalized_vector(v1 - v2) if positive_normal.r <= 0
        z_up = Vector3d.new(0, 0, 1)

        add_oriented_face(group.entities, [pts[0], pts[1], pts[2], pts[3]], z_up * -1.0)
        add_oriented_face(group.entities, [pts[4], pts[5], pts[6], pts[7]], z_up)
        add_oriented_face(group.entities, [pts[0], pts[4], pts[5], pts[1]], direction * -1.0)
        add_oriented_face(group.entities, [pts[3], pts[7], pts[6], pts[2]], direction)
        add_oriented_face(group.entities, [pts[1], pts[2], pts[6], pts[5]], positive_normal * -1.0)
        add_oriented_face(group.entities, [pts[0], pts[3], pts[7], pts[4]], positive_normal)

        # Apply layer if specified
        if options["layer"]
          apply_layer(group, options["layer"])
        end

        # Apply material if specified
        if options["material_id"]
          apply_material(group, options["material_id"])
        end

        prefix = options["default_prefix"] || default_prefix
        naming_options = options.merge(
          "entity_id" => (group.respond_to?(:entityID) ? group.entityID : nil)
        )
        SuBridge::Entities::Naming.apply_group_name(group, naming_options, prefix)
        apply_toolman_attributes(group, options)
        group
      end

      def self.apply_toolman_attributes(group, options)
        return group unless group

        opening_type = options["opening_type"].to_s
        if %w[door window].include?(opening_type)
          SuBridge::EntityManager.set_toolman_attrs(
            group,
            {
              "toolman_generated" => true,
              "toolman_opening_id" => options["opening_id"],
              "toolman_opening_type" => opening_type,
              "toolman_version" => SuBridge::EntityManager::TOOLMAN_VERSION,
            }
          )
          return group
        end

        wall_id = options["toolman_wall_id"] || options["wall_segment_id"] || options["wall_id"]
        return group unless wall_id || options["toolman_generated"]

        SuBridge::EntityManager.set_toolman_attrs(
          group,
          {
            "toolman_generated" => true,
            "toolman_wall_id" => wall_id,
            "toolman_source_id" => options["toolman_source_id"] || options["source_id"] || options["wall_id"],
            "toolman_generation_id" => options["toolman_generation_id"] || options["generation_id"],
            "toolman_geometry_hash" => options["toolman_geometry_hash"] || options["geometry_hash"],
            "toolman_version" => SuBridge::EntityManager::TOOLMAN_VERSION,
          }
        )
        group
      end

      def self.spatial_delta(group)
        bbox = group.bounds
        {
          bounding_box: {
            min: [bbox.min.x.to_mm, bbox.min.y.to_mm, bbox.min.z.to_mm],
            max: [bbox.max.x.to_mm, bbox.max.y.to_mm, bbox.max.z.to_mm],
          },
          volume_mm3: calculate_volume(group),
        }
      end

      def self.apply_layer(entity, layer_name)
        layer = sketchup.active_model.layers[layer_name]
        layer ||= sketchup.active_model.layers.add(layer_name)
        entity.layer = layer
      end

      def self.apply_material(entity, material_id)
        return unless material_id

        material = sketchup.active_model.materials[material_id]
        return unless material

        entity.material = material
      end

      private

      def self.add_oriented_face(entities, points, expected_normal)
        face = entities.add_face(*points)
        orient_face!(face, expected_normal)
        face
      end

      def self.orient_face!(face, expected_normal)
        return face unless face && face.respond_to?(:normal) && face.respond_to?(:reverse!)

        actual_normal = face.normal
        return face unless actual_normal

        face.reverse! if vector_dot(actual_normal, expected_normal) < 0
        face
      end

      def self.normalized_vector(vector)
        length = vector.r
        return Vector3d.new(0, 0, 0) if length <= 0

        vector / length
      end

      def self.vector_dot(first, second)
        first.x.to_f * second.x.to_f +
          first.y.to_f * second.y.to_f +
          first.z.to_f * second.z.to_f
      end

      def self.normalize_openings(openings, wall_length, wall_height)
        cursor = 0.0
        normalized = openings.sort_by { |opening| numeric_opening_value(opening, "offset") }.map do |opening|
          opening_id = opening["opening_id"] || opening[:opening_id]
          raise ::SuBridge::UndoManager::ValidationError, "opening_id required" unless opening_id

          offset = numeric_opening_value(opening, "offset")
          width = numeric_opening_value(opening, "width")
          opening_height = numeric_opening_value(opening, "height")
          sill_height = numeric_opening_value(opening, "sill_height", default: 0.0)
          opening_type = opening["type"] || opening[:type] || "opening"
          sill_height = 0.0 if opening_type == "door"

          if offset < cursor
            raise ::SuBridge::UndoManager::ValidationError, "openings must not overlap"
          end
          if width <= 0 || opening_height <= 0
            raise ::SuBridge::UndoManager::ValidationError, "opening dimensions must be positive"
          end
          if offset + width > wall_length + MIN_PIECE_LENGTH
            raise ::SuBridge::UndoManager::ValidationError, "opening exceeds wall length"
          end
          if sill_height < 0 || sill_height >= wall_height
            raise ::SuBridge::UndoManager::ValidationError, "opening sill_height out of range"
          end

          effective_height = [opening_height, wall_height - sill_height].min
          if effective_height <= 0
            raise ::SuBridge::UndoManager::ValidationError, "opening height out of range"
          end

          cursor = offset + width
          {
            opening_id: opening_id,
            name: (opening["name"] || opening[:name]).to_s.strip,
            infill: (opening["infill"] || opening[:infill]).to_s.strip,
            type: opening_type,
            offset: offset,
            width: width,
            height: effective_height,
            sill_height: sill_height,
            layer: opening["layer"] || opening[:layer],
            swing_direction: opening["swing_direction"] || opening[:swing_direction],
            open_side: opening["open_side"] || opening[:open_side] || "normal",
            open_to_space: opening["open_to_space"] || opening[:open_to_space],
            leaf_thickness_mm: opening["leaf_thickness_mm"] || opening[:leaf_thickness_mm] || opening["leaf_thickness"] || opening[:leaf_thickness],
          }
        end.sort_by { |opening| opening[:offset] }
        absorb_short_side_piers(normalized, wall_length)
      end

      # A pier shorter than 20 mm is taken into the opening instead of
      # becoming a sliver. A longer return stays, so the opening keeps its width.
      def self.absorb_short_side_piers(openings, wall_length)
        return openings if openings.empty?

        first = openings.first
        if first[:offset] > MIN_PIECE_LENGTH && first[:offset] < MIN_SIDE_PIECE
          first[:width] += first[:offset]
          first[:offset] = 0.0
        end
        openings.each_cons(2) do |left, right|
          gap = right[:offset] - (left[:offset] + left[:width])
          if gap > MIN_PIECE_LENGTH && gap < MIN_SIDE_PIECE
            left[:width] += gap
          end
        end
        last = openings.last
        tail = wall_length - (last[:offset] + last[:width])
        if tail > MIN_PIECE_LENGTH && tail < MIN_SIDE_PIECE
          last[:width] += tail
        end
        openings
      end

      def self.numeric_opening_value(opening, key, default: nil)
        value = opening[key] || opening[key.to_sym]
        value = default if value.nil?
        raise ::SuBridge::UndoManager::ValidationError, "#{key} required" if value.nil?

        value.to_f
      end

      def self.create_wall_piece(
        origin,
        direction,
        start_distance,
        end_distance,
        base_z,
        piece_height,
        thickness,
        alignment,
        options,
        segment_id,
        opening: nil,
        wall_cuts: nil,
        wall_length: nil
      )
        return nil if end_distance - start_distance <= MIN_PIECE_LENGTH
        return nil if piece_height <= MIN_PIECE_LENGTH

        start = point_at(origin, direction, start_distance, base_z)
        end_point = point_at(origin, direction, end_distance, base_z)
        piece_name = piece_display_name(segment_id, options, opening: opening)
        # Sill and header are wall masonry; the opening's layer belongs to the leaf/pane only.
        layer = options["layer"] || "Walls"
        # Fresh options — do not inherit parent wall name into leaf labels.
        # Keep Toolman attrs so generation cleanup / idempotent skip cover pieces.
        parent_wall_id = options["toolman_wall_id"] || options["wall_segment_id"] || options["wall_id"]
        create(
          start: start,
          end_point: end_point,
          height: piece_height,
          thickness: thickness,
          alignment: alignment,
          default_prefix: "Wall",
          options: {
            "name" => piece_name,
            "entity_name" => piece_name,
            "wall_segment_id" => segment_id,
            "wall_id" => options["wall_id"],
            "space_id" => options["space_id"],
            "wall_side" => options["wall_side"],
            "layer" => layer,
            "material_id" => options["material_id"],
            "toolman_generated" => true,
            "toolman_wall_id" => parent_wall_id,
            "toolman_source_id" => options["toolman_source_id"] || options["source_id"] || options["wall_id"],
            "toolman_generation_id" => options["toolman_generation_id"] || options["generation_id"],
            "toolman_geometry_hash" => options["toolman_geometry_hash"] || options["geometry_hash"],
            "end_cuts" => piece_end_cuts(wall_cuts, start_distance, end_distance, wall_length),
          }.compact
        )
      end

      # An opening that runs to an oblique (cut) wall end leaves a wedge between
      # its square side and the cut face. Sill and header take the cut, so the
      # wedge is filled only over the opening's own height.
      def self.create_cut_end_wedge(origin, direction, key, opening, wall_cuts, wall_length, thickness, alignment, options, segment_id)
        return nil unless wall_cuts.is_a?(Hash)

        corners = wall_cuts[key] || wall_cuts[key.to_sym]
        return nil unless corners.is_a?(Array) && corners.length == 2

        alongs = corners.map do |corner|
          next nil unless corner.is_a?(Array) && corner.length >= 2

          (Float(corner[0]) - origin.x) * direction.x + (Float(corner[1]) - origin.y) * direction.y
        rescue ArgumentError, TypeError
          nil
        end
        return nil if alongs.any?(&:nil?)

        # A corner level with the opening side would collapse a face, so the
        # wedge then starts just inside the opening.
        stub = MIN_PIECE_LENGTH * 2
        if key == "end"
          return nil unless alongs.max > wall_length + MIN_PIECE_LENGTH

          start_distance = [wall_length, alongs.min - stub].min
          end_distance = start_distance + stub
        else
          return nil unless alongs.min < -MIN_PIECE_LENGTH

          end_distance = [0.0, alongs.max + stub].max
          start_distance = end_distance - stub
        end
        create_wall_piece(
          origin,
          direction,
          start_distance,
          end_distance,
          opening[:sill_height],
          opening[:height],
          thickness,
          alignment,
          options,
          segment_id,
          wall_cuts: { key => corners },
          wall_length: wall_length
        )
      end

      # Only pieces that reach the wall's own start/end take that end's cut.
      def self.piece_end_cuts(wall_cuts, start_distance, end_distance, wall_length)
        return nil unless wall_cuts.is_a?(Hash) && wall_length

        cuts = {}
        start_cut = wall_cuts["start"] || wall_cuts[:start]
        end_cut = wall_cuts["end"] || wall_cuts[:end]
        cuts["start"] = start_cut if start_cut && start_distance <= MIN_PIECE_LENGTH
        cuts["end"] = end_cut if end_cut && end_distance >= wall_length - MIN_PIECE_LENGTH
        cuts.empty? ? nil : cuts
      end

      def self.create_opening_marker(origin, direction, opening, thickness, alignment, options)
        return nil if opening[:type] == "opening"
        # Opening kept in the wall, door leaf / window removed on purpose.
        return nil if opening[:infill] == "none"

        if opening[:type] == "door"
          return create_door_marker(origin, direction, opening, thickness, alignment, options)
        end

        marker_thickness = [DEFAULT_MARKER_THICKNESS, thickness / 4.0].min
        return nil if marker_thickness <= 0

        normal = Vector3d.new(-direction[1], direction[0], 0)
        center_offset = case alignment
                        when "inner" then thickness / 2.0
                        when "outer" then -thickness / 2.0
                        else 0.0
                        end
        offset_vec = normal * center_offset
        start = Vector3d.new(*point_at(origin, direction, opening[:offset], opening[:sill_height])) + offset_vec
        end_point = Vector3d.new(*point_at(origin, direction, opening[:offset] + opening[:width], opening[:sill_height])) + offset_vec
        layer = opening[:layer] || "Windows"
        marker_name = opening_marker_name(opening, options)

        create(
          start: start.to_a,
          end_point: end_point.to_a,
          height: opening[:height],
          thickness: marker_thickness,
          alignment: "center",
          default_prefix: "Window",
          options: {
            "name" => marker_name,
            "entity_name" => marker_name,
            "opening_id" => opening[:opening_id],
            "opening_type" => "window",
            "space_id" => options["space_id"],
            "layer" => layer,
            "default_prefix" => "Window",
          }
        )
      end

      # Distance from the wall path to the face the door swings toward.
      def self.door_swing_face_offset(thickness, alignment, open_side)
        thickness = thickness.to_f
        align = alignment.to_s
        toward_normal = open_side.to_s != "opposite"
        case align
        when "inner"
          toward_normal ? thickness : 0.0
        when "outer"
          toward_normal ? 0.0 : thickness
        else
          thickness / 2.0
        end
      end

      # Hinge sits on the swing-side wall face so the leaf stays out of the wall.
      def self.door_leaf_points(origin, direction, opening, thickness, alignment)
        normal = Vector3d.new(-direction[1], direction[0], 0)
        normal_multiplier = opening[:open_side].to_s == "opposite" ? -1.0 : 1.0
        hinge_distance = if opening[:swing_direction].to_s == "right"
                         opening[:offset].to_f + opening[:width].to_f
                         else
                         opening[:offset].to_f
                         end
        face_offset = door_swing_face_offset(thickness, alignment, opening[:open_side])
        hinge = Vector3d.new(*point_at(origin, direction, hinge_distance, opening[:sill_height]))
        hinge += normal * normal_multiplier * face_offset
        leaf_end = hinge + (normal * normal_multiplier * opening[:width].to_f)
        [hinge, leaf_end]
      end

      def self.door_leaf_thickness(opening)
        raw = opening[:leaf_thickness_mm] || opening["leaf_thickness_mm"] || opening[:leaf_thickness] || opening["leaf_thickness"]
        value = raw.nil? || raw.to_s.strip.empty? ? DEFAULT_DOOR_LEAF_THICKNESS : raw.to_f
        value.positive? ? value : DEFAULT_DOOR_LEAF_THICKNESS
      end

      # The leaf solid is centered on the hinge line. Shift it into the opening
      # so half the leaf thickness does not sit inside the jamb wall.
      def self.door_leaf_opening_shift(direction, opening, leaf_thickness)
        interior = opening[:swing_direction].to_s == "right" ? -1.0 : 1.0
        direction * interior * (leaf_thickness.to_f / 2.0)
      end

      def self.create_door_marker(origin, direction, opening, thickness, alignment, options)
        leaf_thickness = door_leaf_thickness(opening)
        return nil if leaf_thickness <= 0

        hinge, leaf_end = door_leaf_points(origin, direction, opening, thickness, alignment)
        shift = door_leaf_opening_shift(direction, opening, leaf_thickness)
        hinge += shift
        leaf_end += shift
        marker_name = opening_marker_name(opening, options)

        create(
          start: hinge.to_a,
          end_point: leaf_end.to_a,
          height: opening[:height],
          thickness: leaf_thickness,
          alignment: "center",
          default_prefix: "Door",
          options: {
            "name" => marker_name,
            "entity_name" => marker_name,
            "opening_id" => opening[:opening_id],
            "opening_type" => "door",
            "space_id" => options["space_id"],
            "layer" => opening[:layer] || "Doors",
            "swing_direction" => opening[:swing_direction] || "left",
            "open_side" => opening[:open_side] || "normal",
            "open_to_space" => opening[:open_to_space],
            "default_prefix" => "Door",
          }
        )
      end

      # Outliner labels for hosted door/window markers (not wall names).
      def self.opening_marker_name(opening, options)
        explicit = opening[:name].to_s.strip
        return explicit unless explicit.empty?

        space = (options["space_id"] || options[:space_id]).to_s.strip
        kind = case opening[:type].to_s
               when "door" then "门"
               when "window" then "窗"
               else "洞口"
               end
        space.empty? ? kind : "#{space}_#{kind}"
      end

      # Side label without inheriting a stale parent piece name.
      def self.wall_side_label(options)
        side = (options["wall_side"] || options[:wall_side]).to_s
        side_zh = SuBridge::Entities::Naming::SIDE_LABELS[side]
        space = (options["space_id"] || options[:space_id]).to_s.strip
        if side_zh
          return space.empty? ? side_zh : "#{space}_#{side_zh}"
        end

        explicit = options["name"].to_s.strip
        explicit = SuBridge::Entities::Naming.humanize_wall_id(options["wall_id"]) if explicit.empty?
        return explicit unless explicit.empty?

        "墙"
      end

      # Distinct piece names so sill/header/solids are not all「南墙」/「北墙」.
      def self.piece_display_name(segment_id, options, opening: nil)
        raw = segment_id.to_s
        wall_base = wall_side_label(options)

        if raw.end_with?("_solid_after")
          return "#{wall_base}_右段"
        end
        return "#{wall_base}_左端头" if raw.end_with?("_solid_start_wedge")
        return "#{wall_base}_右端头" if raw.end_with?("_solid_end_wedge")
        # Every solid before an opening used to share「左段」. A wall with two or
        # more openings then produced several groups with the same Outliner name.
        if raw =~ /_solid_(\d+)_before\z/
          index = Regexp.last_match(1).to_i
          return "#{wall_base}_左段" if index <= 1
          return "#{wall_base}_中段#{index}"
        end

        if opening
          marker = opening_marker_name(opening, options)
          # These solids are wall above or below the opening. The name starts with 墙.
          return "墙_#{marker}_窗台" if raw.end_with?("_sill") && opening[:type].to_s == "window"
          return "墙_#{marker}_门槛" if raw.end_with?("_sill")
          return "墙_#{marker}_过梁" if raw.end_with?("_header")
        end

        sill_label = raw.match?(/窗|window/i) ? "_窗台" : "_门槛"
        localized = raw
          .gsub(/(?:\b|_)door(?:\b|_)/i, "_门_")
          .gsub(/(?:\b|_)window(?:\b|_)/i, "_窗_")
          .gsub(/_sill\z/, sill_label)
          .gsub(/_header\z/, "_过梁")
          .gsub(/_+/m, "_")
          .gsub(/\A_|_\z/, "")
        return localized unless localized.empty?

        wall_base
      end

      def self.point_at(origin, direction, distance, z_offset)
        [
          origin.x + direction.x * distance,
          origin.y + direction.y * distance,
          origin.z + z_offset,
        ]
      end

      def self.merged_spatial_delta(groups)
        return {} if groups.empty?

        deltas = groups.map { |group| spatial_delta(group) }
        bounds = deltas.map { |delta| delta[:bounding_box] }
        {
          bounding_box: {
            min: [0, 1, 2].map { |index| bounds.map { |box| box[:min][index] }.min },
            max: [0, 1, 2].map { |index| bounds.map { |box| box[:max][index] }.max },
          },
          volume_mm3: deltas.map { |delta| delta[:volume_mm3].to_f }.sum,
        }
      end

      def self.validate_params!(start, end_point, height, thickness, alignment)
        raise ::SuBridge::UndoManager::ValidationError, "start point required" unless start
        raise ::SuBridge::UndoManager::ValidationError, "end point required" unless end_point
        raise ::SuBridge::UndoManager::ValidationError, "height must be positive" unless height && height > 0
        raise ::SuBridge::UndoManager::ValidationError, "thickness must be positive" unless thickness && thickness > 0
        raise ::SuBridge::UndoManager::ValidationError, "invalid alignment" unless ALIGNMENT_MODES.include?(alignment)

        # Check start != end
        if start[0] == end_point[0] && start[1] == end_point[1] && start[2] == end_point[2]
          raise ::SuBridge::UndoManager::ValidationError, "start and end must be different points"
        end
      end

      def self.calculate_volume(group)
        bbox = group.bounds
        # Convert from inches to mm (SketchUp internal units)
        bbox.width.to_mm * bbox.depth.to_mm * bbox.height.to_mm
      end

      # Simple 3D vector class for calculations
      class Vector3d
        attr_reader :x, :y, :z

        def initialize(x, y, z)
          @x = x.to_f
          @y = y.to_f
          @z = z.to_f
        end

        def -(other)
          Vector3d.new(@x - other.x, @y - other.y, @z - other.z)
        end

        def +(other)
          Vector3d.new(@x + other.x, @y + other.y, @z + other.z)
        end

        def *(scalar)
          Vector3d.new(@x * scalar, @y * scalar, @z * scalar)
        end

        def /(scalar)
          Vector3d.new(@x / scalar, @y / scalar, @z / scalar)
        end

        def dot(other)
          @x * other.x + @y * other.y + @z * other.z
        end

        def cross(other)
          Vector3d.new(
            @y * other.z - @z * other.y,
            @z * other.x - @x * other.z,
            @x * other.y - @y * other.x
          )
        end

        def r
          Math.sqrt(@x * @x + @y * @y + @z * @z)
        end

        def to_a
          [@x, @y, @z]
        end

        def [](index)
          to_a[index]
        end
      end
    end
  end
end
