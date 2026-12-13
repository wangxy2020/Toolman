# frozen_string_literal: true

require_relative "spec_helper"
require "su_bridge"
require "su_bridge/entities/wall_builder"

RSpec.describe SuBridge::Entities::WallBuilder do
  class FakeWallFace
    attr_reader :normal

    def initialize(points)
      @normal = self.class.normal_for(points)
    end

    def reverse!
      @normal = Geom::Vector3d.new(-normal.x, -normal.y, -normal.z)
    end

    def self.normal_for(points)
      a, b, c = points
      first = [b.x - a.x, b.y - a.y, b.z - a.z]
      second = [c.x - a.x, c.y - a.y, c.z - a.z]
      cross = [
        first[1] * second[2] - first[2] * second[1],
        first[2] * second[0] - first[0] * second[2],
        first[0] * second[1] - first[1] * second[0],
      ]
      length = Math.sqrt(cross.map { |value| value * value }.sum)
      Geom::Vector3d.new(cross[0] / length, cross[1] / length, cross[2] / length)
    end
  end

  class FakeWallEntities
    attr_reader :faces

    def initialize
      @faces = []
    end

    def add_face(*points)
      face = FakeWallFace.new(points)
      faces << face
      face
    end
  end

  class FakeWallGroup
    attr_reader :entities, :attributes

    def initialize
      @entities = FakeWallEntities.new
      @attributes = {}
    end

    def set_attribute(dict, key, value)
      @attributes[[dict, key]] = value
    end

    def get_attribute(dict, key)
      @attributes[[dict, key]]
    end

    def entityID
      99
    end
  end

  class FakeWallModelEntities
    attr_reader :group

    def initialize(group)
      @group = group
    end

    def add_group
      group
    end
  end

  class FakeWallModel
    attr_reader :entities

    def initialize(group)
      @entities = FakeWallModelEntities.new(group)
    end
  end

  def dot(first, second)
    first.x * second.x + first.y * second.y + first.z * second.z
  end

  def normalized(vector)
    length = Math.sqrt(vector.map { |value| value * value }.sum)
    Geom::Vector3d.new(vector[0] / length, vector[1] / length, vector[2] / length)
  end

  def expected_wall_normals(vertices)
    v1, v2, _v3, v4 = vertices
    direction = normalized([v4[0] - v1[0], v4[1] - v1[1], v4[2] - v1[2]])
    positive_normal = normalized([v1[0] - v2[0], v1[1] - v2[1], v1[2] - v2[2]])

    [
      Geom::Vector3d.new(0, 0, -1),
      Geom::Vector3d.new(0, 0, 1),
      Geom::Vector3d.new(-direction.x, -direction.y, -direction.z),
      direction,
      Geom::Vector3d.new(-positive_normal.x, -positive_normal.y, -positive_normal.z),
      positive_normal,
    ]
  end

  describe ".create_wall_group" do
    it "orients every prism face outward for horizontal wall pieces" do
      group = FakeWallGroup.new
      allow(Sketchup).to receive(:active_model).and_return(FakeWallModel.new(group))

      vertices = described_class.calculate_vertices([0, 0, 0], [1000, 0, 0], 2800, 200, "center")

      described_class.create_wall_group(vertices, {})

      expect(group.entities.faces.length).to eq(6)
      group.entities.faces.zip(expected_wall_normals(vertices)).each do |face, expected_normal|
        expect(dot(face.normal, expected_normal)).to be > 0.99
      end
    end

    it "orients every prism face outward for non-horizontal wall pieces" do
      group = FakeWallGroup.new
      allow(Sketchup).to receive(:active_model).and_return(FakeWallModel.new(group))

      vertices = described_class.calculate_vertices([0, 0, 0], [800, 1200, 0], 2800, 200, "center")

      described_class.create_wall_group(vertices, {})

      expect(group.entities.faces.length).to eq(6)
      group.entities.faces.zip(expected_wall_normals(vertices)).each do |face, expected_normal|
        expect(dot(face.normal, expected_normal)).to be > 0.99
      end
    end

    it "writes Toolman attributes and converts mm at the SketchUp boundary" do
      group = FakeWallGroup.new
      allow(Sketchup).to receive(:active_model).and_return(FakeWallModel.new(group))
      allow(SuBridge::Entities::Naming).to receive(:apply_group_name)

      vertices = described_class.calculate_vertices([0, 0, 0], [2540, 0, 0], 2800, 200, "center")
      described_class.create_wall_group(
        vertices,
        {
          "toolman_wall_id" => "wall_a",
          "toolman_source_id" => "wall_a",
          "toolman_generation_id" => "gen-1",
          "toolman_geometry_hash" => "hash1",
          "toolman_generated" => true,
        }
      )

      expect(group.get_attribute("Toolman", "toolman_generated")).to eq(true)
      expect(group.get_attribute("Toolman", "toolman_wall_id")).to eq("wall_a")
      expect(group.get_attribute("Toolman", "toolman_generation_id")).to eq("gen-1")
      expect(group.get_attribute("Toolman", "toolman_geometry_hash")).to eq("hash1")
      expect(described_class.mm_to_inch(25.4)).to eq(1.0)
    end
  end

  describe ".apply_end_cuts" do
    let(:vertices) { described_class.calculate_vertices([0, 0, 0], [1000, 0, 0], 2800, 200, "center") }

    it "moves the end corners to the joint corners at both base and top" do
      cut = described_class.apply_end_cuts(vertices, { "end" => [[1100, 100], [1000, -100]] }, 200)

      expect(cut[3]).to eq([1100.0, 100.0, 0.0])
      expect(cut[7]).to eq([1100.0, 100.0, 2800.0])
      expect(cut[2]).to eq([1000.0, -100.0, 0.0])
      expect(cut[0]).to eq(vertices[0])
    end

    it "ignores malformed or far-off corners" do
      expect(described_class.apply_end_cuts(vertices, { "end" => [[1100, 100]] }, 200)).to eq(vertices)
      expect(described_class.apply_end_cuts(vertices, { "end" => [["x", 1], [1000, -100]] }, 200)).to eq(vertices)
      expect(described_class.apply_end_cuts(vertices, { "end" => [[9000, 100], [1000, -100]] }, 200)).to eq(vertices)
      expect(described_class.apply_end_cuts(vertices, nil, 200)).to eq(vertices)
    end

    it "only gives a piece the cut of the wall end it actually reaches" do
      cuts = { "start" => [[0, 100], [50, -100]], "end" => [[1100, 100], [1000, -100]] }

      expect(described_class.piece_end_cuts(cuts, 0.0, 400.0, 1000.0)).to eq({ "start" => cuts["start"] })
      expect(described_class.piece_end_cuts(cuts, 600.0, 1000.0, 1000.0)).to eq({ "end" => cuts["end"] })
      expect(described_class.piece_end_cuts(cuts, 400.0, 600.0, 1000.0)).to be_nil
    end
  end
end
